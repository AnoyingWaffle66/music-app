import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { ApiClient, ApiError, type LibraryStatus, type ServerDevice, type ServerInfo } from "@music/api-client";
import { loadSettings, mergeSettings, type ServerConnection } from "../settings";

/**
 * The connection to the user's server: their account on a Linux machine,
 * reached over SSH (usually through Tailscale). The native side keeps the
 * SSH session and a local tunnel to the server; everything else talks to
 * the server through that tunnel's address.
 *
 * There's nothing to choose: with a server, the library is the server's.
 * The app connects at start, reconnects by itself when the connection
 * drops, and pairs this device behind the scenes.
 */

const SCAN_POLL_MS = 1000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** How the connection is doing. */
export type ServerStatus =
    | { kind: "none" }
    | { kind: "connecting"; step: string }
    | { kind: "online" }
    | { kind: "offline"; message: string };

/** Setting a server up, from the form in Settings. */
export type SetupState =
    | { phase: "idle" }
    | { phase: "working"; step: string }
    /** `publicKey`: this device's key, for the user to add on the server. */
    | { phase: "error"; message: string; publicKey?: string };

interface ServerSessionState {
    connection: ServerConnection | null;
    /** The server through the tunnel, while connected. */
    url: string | null;
    status: ServerStatus;
    setup: SetupState;
    info: ServerInfo | null;
    devices: ServerDevice[] | null;
    library: LibraryStatus | null;
    /** Songs kept on this device: from downloaded playlists, and from playing. */
    cacheUsage: { bytes: number; files: number; pinnedBytes: number; pinnedFiles: number } | null;
    /** The last failed action, shown in the Server settings. */
    error: string | null;
}

/** Module-level so the state survives leaving Settings. */
export const useServerSession = create<ServerSessionState>(() => ({
    connection: loadSettings().server,
    url: null,
    status: loadSettings().server ? { kind: "connecting", step: "connecting" } : { kind: "none" },
    setup: { phase: "idle" },
    info: null,
    devices: null,
    library: null,
    cacheUsage: null,
    error: null,
}));

const set = useServerSession.setState;
const get = useServerSession.getState;

/** Matches the steps `ssh_connect` reports (src-tauri/src/ssh/commands.rs). */
const STEP_LABELS: Record<string, string> = {
    connecting: "Connecting…",
    installing: "Installing the server…",
    starting: "Starting the server…",
    pairing: "Pairing this device…",
};

export function stepLabel(step: string): string {
    return STEP_LABELS[step] ?? "Working…";
}

/** Matches `SshError` in src-tauri/src/ssh/mod.rs. */
interface SshError {
    kind: "unreachable" | "hostKeyChanged" | "authFailed" | "unsupported" | "other";
    message: string;
    /** authFailed while setting up: this device's key. */
    publicKey?: string | null;
}

function isSshError(error: unknown): error is SshError {
    return typeof error === "object" && error !== null && "kind" in error && "message" in error;
}

export function describeServerError(error: unknown): string {
    if (error instanceof ApiError) return error.message;
    if (isSshError(error)) return error.message;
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

/** A client for the server, as this device. Fails as "network" while not connected. */
export async function serverClient(): Promise<ApiClient> {
    const { connection, url } = get();

    if (!connection) throw new ApiError("unauthorized", "This device has no server.");
    if (!url) throw new ApiError("network", "Not connected to the server.");

    return new ApiClient({ baseUrl: url, token: await tokenFor(connection.serverId) });
}

export function isConnected(): boolean {
    return get().status.kind === "online";
}

export function defaultDeviceName(): Promise<string> {
    return invoke<string>("default_device_name");
}

// ---------- Connecting ----------

interface ConnectResult {
    url: string;
    hostKey: string;
    installed: boolean;
    upgraded: boolean;
    pairingCode: string | null;
}

async function sshConnect(request: {
    host: string;
    port: number;
    user: string;
    password?: string;
    hostKey: string | null;
    wantPairingCode: boolean;
    deviceName: string;
}, onStep: (step: string) => void): Promise<ConnectResult> {
    const stop = await listen<string>("ssh:progress", event => onStep(event.payload));

    try {
        return await invoke<ConnectResult>("ssh_connect", { request });
    } finally {
        stop();
    }
}

let connecting: Promise<boolean> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = RETRY_MIN_MS;

function scheduleReconnect(): void {
    if (retryTimer || !get().connection) return;

    retryTimer = setTimeout(() => {
        retryTimer = null;
        void connectServer();
    }, retryDelay);

    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

/**
 * Connects to the configured server: over SSH, making sure the app's server
 * program runs there (installing an upgrade if this app carries a newer
 * one), then through the tunnel, pairing this device if it isn't yet.
 * Retries by itself while the server can't be reached. Resolves with
 * whether it's connected.
 */
export function connectServer(): Promise<boolean> {
    connecting ??= connect().finally(() => {
        connecting = null;
    });
    return connecting;
}

async function connect(): Promise<boolean> {
    const connection = get().connection;
    if (!connection) return false;

    set({ status: { kind: "connecting", step: "connecting" } });

    try {
        let token = await tokenFor(connection.serverId);
        const result = await sshConnect(
            {
                host: connection.host,
                port: connection.port,
                user: connection.user,
                hostKey: connection.hostKey,
                wantPairingCode: !token,
                deviceName: await defaultDeviceName(),
            },
            step => set({ status: { kind: "connecting", step } })
        );

        // No token (or one the server forgot): pair again, with the code the
        // server handed over SSH. Having the SSH login is the permission.
        if (!token && result.pairingCode) token = await pairDevice(connection, result.url, result.pairingCode);

        const client = new ApiClient({ baseUrl: result.url, token });

        try {
            await client.info();
        } catch (error) {
            if (!(error instanceof ApiError && error.kind === "unauthorized")) throw error;

            await deleteToken(connection.serverId);
            return reconnectAfterRevoke();
        }

        set({ url: result.url, status: { kind: "online" }, error: null });
        retryDelay = RETRY_MIN_MS;
        await afterConnected();
        return true;
    } catch (error) {
        set({ url: null, status: { kind: "offline", message: describeServerError(error) } });

        // A changed server identity or a refused login won't fix itself.
        const permanent = isSshError(error) && (error.kind === "hostKeyChanged" || error.kind === "authFailed");
        if (!permanent) scheduleReconnect();

        await afterDisconnected();
        return false;
    }
}

let revokeRetries = 0;

/** The server forgot this device (e.g. removed in its device list): pair again once. */
async function reconnectAfterRevoke(): Promise<boolean> {
    if (revokeRetries++ > 0) {
        revokeRetries = 0;
        set({ url: null, status: { kind: "offline", message: "The server refused this device." } });
        return false;
    }

    connecting = null;
    const result = await connect();
    revokeRetries = 0;
    return result;
}

async function pairDevice(connection: ServerConnection, url: string, code: string): Promise<string> {
    const paired = await new ApiClient({ baseUrl: url }).pair(code, await defaultDeviceName());
    await saveToken(paired.serverId, paired.token);

    if (paired.deviceId !== connection.deviceId || paired.serverName !== connection.serverName) {
        const updated = { ...connection, deviceId: paired.deviceId, serverName: paired.serverName };
        mergeSettings({ server: updated });
        set({ connection: updated });
    }

    return paired.token;
}

/** Points playback, live updates and the library at the (now reachable) server. */
async function afterConnected(): Promise<void> {
    await syncActiveServer();
    restartEvents();
    void refreshServer();
    await reloadLibrary();
    // Everything made or changed offline goes up now.
    void import("./sync").then(sync => sync.runSync());
}

async function afterDisconnected(): Promise<void> {
    await syncActiveServer();
    restartEvents();
}

/** The connection dropped (requests fail): mark offline and reconnect. */
export function connectionLost(message = "Lost the connection to the server."): void {
    if (!get().connection || get().status.kind !== "online") return;

    set({ url: null, status: { kind: "offline", message } });
    void afterDisconnected();
    void connectServer();
}

/**
 * Sets up a server from the form: connects over SSH with the password (it
 * may be empty; it's used once and never stored), installs and starts the
 * server program, pairs this device, and switches the library to the
 * server's. A second device does the same and joins the existing server.
 */
export async function setUpServer(host: string, user: string, password: string, port = 22): Promise<boolean> {
    set({ setup: { phase: "working", step: "connecting" } });

    try {
        const deviceName = await defaultDeviceName();
        const result = await sshConnect(
            { host: host.trim(), port, user: user.trim(), password, hostKey: null, wantPairingCode: true, deviceName },
            step => set({ setup: { phase: "working", step } })
        );

        if (!result.pairingCode) throw new Error("The server didn't give a pairing code.");

        const paired = await new ApiClient({ baseUrl: result.url }).pair(result.pairingCode, deviceName);
        await saveToken(paired.serverId, paired.token);

        const connection: ServerConnection = {
            host: host.trim(),
            port,
            user: user.trim(),
            hostKey: result.hostKey,
            serverId: paired.serverId,
            serverName: paired.serverName,
            deviceId: paired.deviceId,
        };

        mergeSettings({ server: connection });
        set({ connection, url: result.url, status: { kind: "online" }, setup: { phase: "idle" }, error: null });

        await switchLibrary();
        await afterConnected();
        return true;
    } catch (error) {
        const publicKey = isSshError(error) && error.kind === "authFailed" ? (error.publicKey ?? undefined) : undefined;
        set({ setup: { phase: "error", message: describeServerError(error), publicKey } });
        return false;
    }
}

/** Songs, playlists, likes and Spotify follow whether there's a server. */
async function switchLibrary(): Promise<void> {
    const { switchCollectionsToCurrentMode } = await import("../stores/collections-store");
    const { resetSpotifySession } = await import("../spotify/spotify-session");

    resetSpotifySession();
    await switchCollectionsToCurrentMode();
}

async function reloadLibrary(): Promise<void> {
    const { useLibraryStore } = await import("../stores/library-store");

    try {
        await useLibraryStore.getState().refresh();
    } catch (error) {
        console.error(`Failed to load the library: ${describeServerError(error)}`);
    }
}

/** Forgets the server on this device (after removing it, or leaving it). */
export async function forgetServer(): Promise<void> {
    const connection = get().connection;

    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;

    await invoke("ssh_disconnect").catch(() => {});
    mergeSettings({ server: null });
    set({
        connection: null,
        url: null,
        status: { kind: "none" },
        info: null,
        devices: null,
        library: null,
        error: null,
    });

    if (connection) {
        await deleteToken(connection.serverId).catch(() => {});
        await invoke("ssh_forget", { host: connection.host, port: connection.port, user: connection.user }).catch(() => {});
    }

    await afterDisconnected();
    await switchLibrary();
    await reloadLibrary();
}

/**
 * Tells the native side where server songs are fetched from (the tunnel),
 * or that there's no connection (only saved songs play).
 */
export async function syncActiveServer(): Promise<void> {
    const { connection, url } = get();

    try {
        await invoke("server_set_active", {
            url: connection && url ? url : null,
            serverId: connection && url ? connection.serverId : null,
        });
    } catch (error) {
        console.error(`Failed to set up server playback: ${error}`);
    }
}

/** Reconnects live updates to match the connection. */
function restartEvents(): void {
    void import("./server-events").then(events => events.restartServerEvents());
}

function handleError(error: unknown, action: string): void {
    if (error instanceof ApiError && error.kind === "network") {
        connectionLost(error.message);
        return;
    }

    set({ error: `Couldn't ${action}: ${describeServerError(error)}` });
}

/** Reloads the server's info and devices (for Settings). */
export async function refreshServer(): Promise<void> {
    if (!get().url) return;

    try {
        const client = await serverClient();
        const [info, devices, library] = await Promise.all([client.info(), client.devices(), client.libraryStatus()]);
        set({ info, devices, library, error: null });

        if (library.scanning) void waitForScan();
    } catch (error) {
        handleError(error, "reach the server");
    }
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

// ---------- The server's library ----------

let watchingScan = false;

/** Follows a server scan to its end, then reloads the songs. */
async function waitForScan(): Promise<void> {
    if (watchingScan) return;
    watchingScan = true;

    try {
        const client = await serverClient();

        for (;;) {
            const library = await client.libraryStatus();
            set({ library });
            if (!library.scanning) break;
            await new Promise(resolve => setTimeout(resolve, SCAN_POLL_MS));
        }

        await reloadLibrary();
    } catch (error) {
        handleError(error, "follow the library scan");
    } finally {
        watchingScan = false;
    }
}

export async function rescanServerLibrary(): Promise<void> {
    try {
        set({ library: await (await serverClient()).scanLibrary(), error: null });
        void waitForScan();
    } catch (error) {
        handleError(error, "rescan the server's library");
    }
}

// ---------- Songs saved on this device ----------

export async function loadCacheUsage(): Promise<void> {
    try {
        set({ cacheUsage: await invoke<{ bytes: number; files: number; pinnedBytes: number; pinnedFiles: number }>("server_cache_usage") });
    } catch (error) {
        console.error(`Failed to read the song cache: ${error}`);
    }
}

// Coming back online (Wi-Fi, Tailscale): try right away.
window.addEventListener("online", () => {
    if (get().connection && get().status.kind !== "online") {
        retryDelay = RETRY_MIN_MS;
        void connectServer();
    }
});
