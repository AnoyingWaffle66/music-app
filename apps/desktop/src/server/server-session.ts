import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import {
    ApiClient,
    ApiError,
    normalizeServerUrl,
    type PairingCode,
    type ServerDevice,
    type ServerHealth,
    type ServerInfo,
} from "@music/api-client";
import { loadSettings, mergeSettings, type ServerConnection } from "../settings";

/** How reachable the paired server is. */
export type ServerStatus =
    | { kind: "unknown" }
    | { kind: "checking" }
    | { kind: "online"; latencyMs: number; version: string }
    | { kind: "offline"; message: string }
    /** The server no longer accepts this device's token. */
    | { kind: "revoked" };

interface ServerSessionState {
    connection: ServerConnection | null;
    status: ServerStatus;
    info: ServerInfo | null;
    devices: ServerDevice[] | null;
    /** The last code made for pairing another device. */
    pairingCode: PairingCode | null;
    /** The last failed action, shown in the Server settings. */
    error: string | null;
}

/** Module-level so the state survives leaving Settings. */
export const useServerSession = create<ServerSessionState>(() => ({
    connection: loadSettings().server,
    status: { kind: "unknown" },
    info: null,
    devices: null,
    pairingCode: null,
    error: null,
}));

const set = useServerSession.setState;
const get = useServerSession.getState;

export function describeServerError(error: unknown): string {
    if (error instanceof ApiError) return error.message;
    if (error instanceof Error) return error.message;
    return String(error);
}

// ---------- Token (OS credential store) ----------

let cachedToken: { serverId: string; token: string | null } | null = null;

async function tokenFor(serverId: string): Promise<string | null> {
    if (cachedToken?.serverId !== serverId) {
        cachedToken = { serverId, token: await invoke<string | null>("server_token_get", { serverId }) };
    }

    return cachedToken.token;
}

async function saveToken(serverId: string, token: string): Promise<void> {
    await invoke("server_token_set", { serverId, token });
    cachedToken = { serverId, token };
}

async function deleteToken(serverId: string): Promise<void> {
    cachedToken = null;
    await invoke("server_token_delete", { serverId });
}

/** A client for the paired server, authenticated as this device. */
export async function serverClient(): Promise<ApiClient> {
    const connection = get().connection;

    if (!connection) throw new ApiError("unauthorized", "This device isn't paired with a server.");

    return new ApiClient({ baseUrl: connection.url, token: await tokenFor(connection.serverId) });
}

// ---------- Before pairing ----------

export interface ServerCheck {
    url: string;
    health: ServerHealth;
    latencyMs: number;
}

/** Checks that `address` is a reachable music server. */
export async function checkServerAddress(address: string): Promise<ServerCheck> {
    const url = normalizeServerUrl(address);

    if (!url) throw new ApiError("invalid", "Enter the server's address, e.g. 192.168.1.10:4600.");

    const started = performance.now();
    const health = await new ApiClient({ baseUrl: url }).health();

    return { url, health, latencyMs: Math.round(performance.now() - started) };
}

export function defaultDeviceName(): Promise<string> {
    return invoke<string>("default_device_name");
}

/** Pairs this device with the server at `address` using a one-time code. */
export async function pairWithServer(address: string, code: string, deviceName: string): Promise<void> {
    const url = normalizeServerUrl(address);

    if (!url) throw new ApiError("invalid", "Enter the server's address, e.g. 192.168.1.10:4600.");

    const result = await new ApiClient({ baseUrl: url }).pair(code, deviceName.trim());

    await saveToken(result.serverId, result.token);

    const connection: ServerConnection = {
        url,
        serverId: result.serverId,
        serverName: result.serverName,
        deviceId: result.deviceId,
    };

    mergeSettings({ server: connection });
    set({ connection, status: { kind: "unknown" }, info: null, devices: null, pairingCode: null, error: null });

    void refreshServer();
}

// ---------- While paired ----------

function forgetLocally(): void {
    const connection = get().connection;

    mergeSettings({ server: null });
    set({ connection: null, status: { kind: "unknown" }, info: null, devices: null, pairingCode: null, error: null });

    if (connection) {
        void deleteToken(connection.serverId).catch(error =>
            console.error(`Failed to remove server token: ${error}`)
        );
    }
}

/** Marks the device revoked when the server rejects its token. */
function handleError(error: unknown, action: string): void {
    if (error instanceof ApiError && error.kind === "unauthorized") {
        set({ status: { kind: "revoked" }, info: null, devices: null, pairingCode: null, error: null });
        return;
    }

    if (error instanceof ApiError && error.kind === "network") {
        set({ status: { kind: "offline", message: error.message }, error: null });
        return;
    }

    set({ error: `Couldn't ${action}: ${describeServerError(error)}` });
}

/** Checks the server and reloads its info and devices. */
export async function refreshServer(): Promise<void> {
    const connection = get().connection;
    if (!connection || get().status.kind === "checking") return;

    set({ status: { kind: "checking" }, error: null });

    try {
        const client = await serverClient();
        const started = performance.now();
        const health = await client.health();
        const latencyMs = Math.round(performance.now() - started);

        if (health.serverId !== connection.serverId) {
            set({
                status: {
                    kind: "offline",
                    message: "A different music server answers at this address now. Unpair and pair with it again.",
                },
            });
            return;
        }

        const [info, devices] = await Promise.all([client.info(), client.devices()]);

        if (info.name !== connection.serverName) {
            const updated = { ...connection, serverName: info.name };
            mergeSettings({ server: updated });
            set({ connection: updated });
        }

        set({ status: { kind: "online", latencyMs, version: health.version }, info, devices });
    } catch (error) {
        handleError(error, "reach the server");
        if (get().status.kind === "checking") set({ status: { kind: "unknown" } });
    }
}

/**
 * Unpairs this device: removes it from the server (when reachable) and
 * forgets the token. Works offline too; the server then still lists the
 * device until it's revoked from another one.
 */
export async function unpairServer(): Promise<void> {
    const connection = get().connection;
    if (!connection) return;

    if (get().status.kind !== "revoked") {
        try {
            await (await serverClient()).removeDevice(connection.deviceId);
        } catch (error) {
            console.warn(`Couldn't remove this device from the server: ${describeServerError(error)}`);
        }
    }

    forgetLocally();
}

export async function renameThisDevice(name: string): Promise<boolean> {
    try {
        const device = await (await serverClient()).renameCurrentDevice(name);
        set(state => ({
            devices: state.devices?.map(d => (d.id === device.id ? device : d)) ?? null,
            error: null,
        }));
        return true;
    } catch (error) {
        handleError(error, "rename this device");
        return false;
    }
}

/** Revokes another device's access. */
export async function revokeDevice(id: string): Promise<void> {
    try {
        await (await serverClient()).removeDevice(id);
        set(state => ({ devices: state.devices?.filter(d => d.id !== id) ?? null, error: null }));
    } catch (error) {
        handleError(error, "remove the device");
    }
}

export async function createPairingCode(): Promise<void> {
    try {
        const pairingCode = await (await serverClient()).createPairingCode();
        set({ pairingCode, error: null });
    } catch (error) {
        handleError(error, "make a pairing code");
    }
}

export function clearPairingCode(): void {
    set({ pairingCode: null });
}
