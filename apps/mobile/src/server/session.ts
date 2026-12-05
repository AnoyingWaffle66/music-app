import * as SecureStore from "expo-secure-store";
import * as Device from "expo-device";
import { Alert, AppState } from "react-native";
import { create } from "zustand";
import { ApiClient, ApiError, pairingCodeSchema } from "@music/api-client";
import * as Ssh from "../../modules/music-ssh";
import { settings, updateSettings, type ServerConnection } from "../settings";

/**
 * The phone's connection to the user's server, as the desktop makes it
 * (apps/desktop/src/server/server-session.ts): SSH to their account on the
 * server's machine (usually through Tailscale), a local tunnel to the
 * server program, and a device token from pairing.
 *
 * The phone only joins a server the desktop app has set up. Installing,
 * upgrading, the music folder and removing the server stay on the desktop.
 */

export const SETUP_ON_DESKTOP = "Set up your server from the desktop app first (Settings → Server). Then join it here with the same login.";

const NO_SERVER = "There's no music server on this account yet. " + SETUP_ON_DESKTOP;

const PROGRAM = '"$HOME/.music-server/bin/music-server"';
const CONFIG = '"$HOME/.music-server/server.toml"';
/** Keys this app adds to `authorized_keys` carry this (as on the desktop). */
const KEY_COMMENT_PREFIX = "music-app";

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

export type ServerStatus =
    { kind: "none" } | { kind: "connecting"; step: string } | { kind: "online" } | { kind: "offline"; message: string };

export type SetupState =
    | { phase: "idle" }
    | { phase: "working"; step: string }
    /**
     * A server this phone hasn't seen: nothing was sent to it. The user
     * checks `fingerprint`, then joins again with it (see {@link joinServer}).
     */
    | { phase: "confirmHostKey"; message: string; fingerprint: string }
    /** `publicKey`: this phone's key, for the user to add on the server. */
    | { phase: "error"; message: string; publicKey?: string };

interface SessionState {
    /** The server through the tunnel, while connected. */
    url: string | null;
    token: string | null;
    status: ServerStatus;
    setup: SetupState;
}

export const useSession = create<SessionState>(() => ({
    url: null,
    token: null,
    status: settings().server ? { kind: "connecting", step: "Connecting…" } : { kind: "none" },
    setup: { phase: "idle" },
}));

const set = useSession.setState;
const get = useSession.getState;

// ---------- Secrets ----------

/** Secure-store keys allow only letters, digits, `.`, `-` and `_`. */
function secretKey(prefix: string, id: string): string {
    return `${prefix}.${id.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

function targetId(target: { host: string; port: number; user: string }): string {
    return `${target.user}@${target.host}:${target.port}`;
}

export function deviceName(): string {
    return Device.deviceName ?? Device.modelName ?? "Phone";
}

function keyComment(): string {
    return `${KEY_COMMENT_PREFIX} ${deviceName()}`;
}

/** This phone's SSH key for `target`, made on first use. */
async function deviceKey(target: { host: string; port: number; user: string }): Promise<string> {
    const key = secretKey("ssh-key", targetId(target));
    const saved = await SecureStore.getItemAsync(key);
    if (saved) return saved;

    const made = Ssh.generateDeviceKey(keyComment()).deviceKey;
    await SecureStore.setItemAsync(key, made);
    return made;
}

const tokenKey = (serverId: string) => secretKey("server-token", serverId);

// ---------- Talking to the server ----------

/** The server's API, through the tunnel. Throws a network error while offline. */
export async function serverClient(): Promise<ApiClient> {
    const { url, token } = get();
    if (!url || !token) throw new ApiError("network", "Not connected to the server.");
    return new ApiClient({ baseUrl: url, token });
}

export function hasServer(): boolean {
    return settings().server !== null;
}

export function describeServerError(error: unknown): string {
    if (error instanceof ApiError) return error.message;
    if (error instanceof Error) return error.message;
    return String(error);
}

/** The port in `listen = "127.0.0.1:<port>"`, as the desktop reads it. */
function portFromConfig(config: string): number | null {
    const line = config.split("\n").find(line => line.trimStart().startsWith("listen"));
    const port = Number(line?.split(":").pop()?.trim().replace(/"/g, ""));
    return Number.isInteger(port) && port > 0 ? port : null;
}

/** The server program's port, or null when it isn't installed on this account. */
async function installedPort(): Promise<number | null> {
    const result = await Ssh.exec(`[ -x ${PROGRAM} ] && cat ${CONFIG}`);
    return result.status === 0 ? portFromConfig(result.stdout) : null;
}

/** Adds this phone's key to `authorized_keys` (the desktop's own snippet). */
async function addDeviceKey(key: string): Promise<void> {
    const line = Ssh.authorizedKey(key, keyComment());
    const result = await Ssh.exec(
        "IFS= read -r line; umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys " +
            "&& chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys " +
            '&& (grep -qxF -- "$line" ~/.ssh/authorized_keys || printf \'%s\\n\' "$line" >> ~/.ssh/authorized_keys)',
        `${line}\n`,
    );
    if (result.status !== 0) throw new Error(`Couldn't save this phone's key on the server: ${result.stderr.trim()}`);
}

async function pairingCode(): Promise<string> {
    const result = await Ssh.exec(`${PROGRAM} pairing-code --json --config ${CONFIG}`);
    if (result.status !== 0) throw new Error(`Couldn't pair this phone: ${result.stderr.trim() || result.stdout.trim()}`);
    return pairingCodeSchema.parse(JSON.parse(result.stdout)).code;
}

/** The tunnel's address, with the server program started if it isn't running. */
async function tunnel(port: number): Promise<{ url: string; serverId: string; serverName: string }> {
    const url = `http://127.0.0.1:${await Ssh.openTunnel(port)}`;
    const probe = new ApiClient({ baseUrl: url, timeoutMs: 5_000 });

    try {
        const health = await probe.health();
        return { url, serverId: health.serverId, serverName: health.name };
    } catch (error) {
        if (!(error instanceof ApiError && error.kind === "network")) throw error;
    }

    // Not answering: start it (as the desktop does on connect), then retry.
    await Ssh.exec(`${PROGRAM} service start --config ${CONFIG}`);
    for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        try {
            const health = await probe.health();
            return { url, serverId: health.serverId, serverName: health.name };
        } catch {
            // Still starting.
        }
    }
    throw new Error("The server program isn't answering. Open the desktop app to check on it.");
}

async function pair(url: string): Promise<{
    token: string;
    deviceId: string;
    serverId: string;
    serverName: string;
}> {
    const code = await pairingCode();
    const result = await new ApiClient({ baseUrl: url }).pair(code, deviceName());
    await SecureStore.setItemAsync(tokenKey(result.serverId), result.token);
    return result;
}

// ---------- Joining ----------

export interface JoinForm {
    host: string;
    port: number;
    user: string;
    password: string;
}

function failSetup(message: string, publicKey?: string): void {
    set({ setup: { phase: "error", message, publicKey } });
}

/** Back to the form, after declining to trust a server. */
export function cancelSetup(): void {
    set({ setup: { phase: "idle" } });
}

function askLibraryCopy(): Promise<boolean | null> {
    return new Promise(resolve => {
        Alert.alert(
            "Copy your music library?",
            "Copy this phone's songs, playlists and likes to the server? If you skip, your music folder stays local.",
            [
                { text: "Join without copying", onPress: () => resolve(false) },
                { text: "Cancel", style: "cancel", onPress: () => resolve(null) },
                { text: "Copy and join", onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(null) },
        );
    });
}

/**
 * Joins the server on the user's account: signs in, adds this phone's key,
 * pairs. The first try stops at `confirmHostKey` before anything is sent;
 * `confirmedHostKey` is the fingerprint the user then checked.
 */
export async function joinServer(form: JoinForm, confirmedHostKey: string | null = null): Promise<void> {
    if (hasServer() || get().setup.phase === "working") return;

    const target = {
        host: form.host.trim(),
        port: form.port,
        user: form.user.trim(),
    };
    if (!target.host || !target.user) {
        failSetup("Enter the server's address and your username on it.");
        return;
    }

    set({ setup: { phase: "working", step: "Connecting…" } });

    try {
        const key = await deviceKey(target);
        const signedIn = await Ssh.connect({
            ...target,
            password: form.password,
            deviceKey: key,
            expectedHostKey: confirmedHostKey,
        });

        if (!signedIn.ok && signedIn.kind === "confirmHostKey" && signedIn.fingerprint) {
            set({ setup: { phase: "confirmHostKey", message: signedIn.message, fingerprint: signedIn.fingerprint } });
            return;
        }

        if (!signedIn.ok) {
            const keysOnly =
                signedIn.kind === "authFailed" && signedIn.methods.length > 0 && signedIn.methods.every(m => m === "publickey");
            failSetup(signedIn.message, keysOnly ? Ssh.authorizedKey(key, keyComment()) : undefined);
            return;
        }

        if (signedIn.signIn !== "deviceKey") {
            set({ setup: { phase: "working", step: "Saving this phone's key…" } });
            await addDeviceKey(key);
        }

        set({ setup: { phase: "working", step: "Finding the server…" } });
        const port = await installedPort();
        if (port === null) {
            await Ssh.disconnect();
            failSetup(NO_SERVER);
            return;
        }

        const reached = await tunnel(port);

        set({ setup: { phase: "working", step: "Choosing whether to copy the library…" } });
        const copyLocalLibrary = await askLibraryCopy();
        if (copyLocalLibrary === null) {
            await Ssh.disconnect();
            cancelSetup();
            return;
        }

        set({ setup: { phase: "working", step: "Pairing this phone…" } });
        const paired = await pair(reached.url);

        const connection: ServerConnection = {
            ...target,
            hostKey: signedIn.hostKey,
            serverId: paired.serverId,
            serverName: paired.serverName,
            deviceId: paired.deviceId,
            copyLocalLibrary,
        };

        updateSettings({ server: connection });
        set({
            url: reached.url,
            token: paired.token,
            status: { kind: "online" },
            setup: { phase: "idle" },
        });
        retryDelay = RETRY_MIN_MS;
        connected();
    } catch (error) {
        await Ssh.disconnect().catch(() => {});
        failSetup(describeServerError(error));
    }
}

// ---------- Staying connected ----------

let connecting: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = RETRY_MIN_MS;
const onlineListeners = new Set<() => void>();

/** Called every time the connection comes up. Returns an unsubscribe. */
export function onConnected(listener: () => void): () => void {
    onlineListeners.add(listener);
    return () => onlineListeners.delete(listener);
}

function connected(): void {
    onlineListeners.forEach(listener => listener());
}

function scheduleRetry(): void {
    if (retryTimer || !hasServer()) return;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        void connectServer();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

/** Connects to the joined server (at start, after a drop, on returning to the app). */
export function connectServer(): Promise<void> {
    const connection = settings().server;
    if (!connection) {
        set({ status: { kind: "none" } });
        return Promise.resolve();
    }
    if (get().status.kind === "online" && Ssh.isConnected()) return Promise.resolve();

    connecting ??= (async () => {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = null;
        set({ status: { kind: "connecting", step: "Connecting…" } });

        try {
            const key = await deviceKey(connection);
            const signedIn = await Ssh.connect({
                ...connection,
                deviceKey: key,
                expectedHostKey: connection.hostKey,
            });

            if (!signedIn.ok) {
                set({
                    url: null,
                    status: { kind: "offline", message: signedIn.message },
                });
                // A refused login or changed identity won't fix itself.
                if (signedIn.kind === "unreachable" || signedIn.kind === "other") scheduleRetry();
                return;
            }

            const port = await installedPort();
            if (port === null) {
                set({
                    url: null,
                    status: {
                        kind: "offline",
                        message: "The server is no longer on this account. " + SETUP_ON_DESKTOP,
                    },
                });
                return;
            }

            const reached = await tunnel(port);
            if (reached.serverId !== connection.serverId) {
                set({
                    url: null,
                    status: {
                        kind: "offline",
                        message: "A different server answers on this account now. Sign out in Settings and join it again.",
                    },
                });
                return;
            }

            let token = await SecureStore.getItemAsync(tokenKey(connection.serverId));
            let deviceId = connection.deviceId;

            const tokenWorks = token
                ? await new ApiClient({ baseUrl: reached.url, token })
                      .devices()
                      .then(() => true)
                      .catch(error => !(error instanceof ApiError && error.kind === "unauthorized"))
                : false;

            if (!tokenWorks) {
                set({ status: { kind: "connecting", step: "Pairing this phone…" } });
                const paired = await pair(reached.url);
                token = paired.token;
                deviceId = paired.deviceId;
            }

            updateSettings({
                server: { ...connection, serverName: reached.serverName, deviceId },
            });
            set({ url: reached.url, token, status: { kind: "online" } });
            retryDelay = RETRY_MIN_MS;
            connected();
        } catch (error) {
            set({
                url: null,
                status: { kind: "offline", message: describeServerError(error) },
            });
            scheduleRetry();
        }
    })().finally(() => {
        connecting = null;
    });

    return connecting;
}

/** The connection dropped (SSH closed, or the server asked to pair again). */
export function connectionLost(message = "The connection to the server dropped."): void {
    if (!hasServer()) return;
    set({ url: null, status: { kind: "offline", message } });
    scheduleRetry();
}

/** Forgets the server on this phone: unpairs, and removes its token. */
export async function signOut(): Promise<void> {
    const connection = settings().server;
    if (!connection) return;

    try {
        const client = await serverClient();
        await client.removeDevice(connection.deviceId);
    } catch {
        // Offline: the device stays listed on the server until removed there.
    }

    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    await SecureStore.deleteItemAsync(tokenKey(connection.serverId)).catch(() => {});
    await Ssh.disconnect().catch(() => {});
    updateSettings({ server: null, downloadedPlaylists: [] });
    set({
        url: null,
        token: null,
        status: { kind: "none" },
        setup: { phase: "idle" },
    });
}

/** Starts the connection and keeps it up: on SSH drops and when the app comes back. */
export function startSession(): () => void {
    const dropped = Ssh.onDisconnected(message => connectionLost(message));
    const appState = AppState.addEventListener("change", state => {
        if (state === "active") void connectServer();
    });

    void connectServer();

    return () => {
        dropped.remove();
        appState.remove();
    };
}
