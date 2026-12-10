import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { ApiClient, ApiError, libraryStatusSchema, type LibraryStatus, type ServerDevice, type ServerInfo, type SongQuality } from "@music/api-client";
import { loadSettings, mergeSettings, type ServerConnection } from "../settings";
import { confirmDialog, notify, promptDialog } from "../stores/ui-store";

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
    updating: "Updating the server…",
    starting: "Starting the server…",
    pairing: "Pairing this device…",
    choosingLibrary: "Choosing the music folder…",
    checkingIdentity: "Checking the server's identity…",
    movingLibrary: "Moving the music folder…",
    restarting: "Restarting the server…",
};

export function stepLabel(step: string): string {
    return STEP_LABELS[step] ?? "Working…";
}

/** Matches `SshError` in src-tauri/src/ssh/mod.rs. */
interface SshError {
    kind: "unreachable" | "hostKeyChanged" | "confirmHostKey" | "authFailed" | "needsLibraryDir" | "unsupported" | "other";
    message: string;
    /** authFailed while setting up: this device's key. */
    publicKey?: string | null;
    /** needsLibraryDir: the folder to offer. */
    suggested?: string;
    /** confirmHostKey: the new server's identity, for the user to check. */
    fingerprint?: string;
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
    /** Set when the server was just updated to the program this app carries. */
    updated: { from: string | null; to: string | null } | null;
    /** The server's version, when it's newer than the program this app carries (it's left as is). */
    newerServer: string | null;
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
    libraryDir?: string;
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
 * program runs there (updating it if it runs another, and saying so), then
 * through the tunnel, pairing this device if it isn't yet.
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
        announceUpdate(result);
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

const UPDATE_TOAST_MS = 8000;

/** The toast after the server was updated to the program this app carries. */
function updateMessage({ from, to }: NonNullable<ConnectResult["updated"]>): string {
    if (from && to && from !== to) return `Server was updated from v${from} → v${to}`;
    if (to) return from === to ? `Server was updated (v${to})` : `Server was updated to v${to}`;
    return "Server was updated";
}

/** Once per app run: it's the same news at every reconnect. */
let toldNewerServer = false;

function announceUpdate({ updated, newerServer }: Pick<ConnectResult, "updated" | "newerServer">): void {
    if (updated) notify(updateMessage(updated), UPDATE_TOAST_MS);
    else if (newerServer && !toldNewerServer) {
        toldNewerServer = true;
        notify(`The server runs a newer version (v${newerServer}) than this app. Update this app to get its new features.`, UPDATE_TOAST_MS);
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

/** The music folder typed last while setting up, offered again after a failed try. */
let lastLibraryDir: string | null = null;

/** A folder path on the server: absolute, or under the home folder. */
export function isServerFolderPath(path: string): boolean {
    return path.startsWith("/") || path === "~" || path.startsWith("~/");
}

/** Shows a new server's identity before anything is sent to it. */
function confirmHostKey(message: string): Promise<boolean> {
    return confirmDialog({
        title: "Is this your server?",
        message: `${message}\n\nOnly continue if the fingerprints match.`,
        confirmLabel: "It's my server",
    });
}

/** Asks where a new server keeps the music. Null if cancelled. */
function askLibraryDir(suggested: string): Promise<string | null> {
    return promptDialog({
        title: "Music folder on the server",
        message:
            "Where should the server keep your music? Any folder on the server works, for example a mounted drive like /mnt/music. " +
            "It's created if it doesn't exist, and your account on the server must be able to write to it.",
        initialValue: lastLibraryDir ?? suggested,
        placeholder: suggested,
        maxLength: 4096,
        isValid: isServerFolderPath,
        confirmLabel: "Set up server",
    });
}

/**
 * Sets up a server from the form: connects over SSH with the password (it
 * may be empty; it's used once and never stored), installs and starts the
 * server program, pairs this device, and switches the library to the
 * server's. A new install first asks where the music goes; a second device
 * joins the existing server without asking.
 */
export async function setUpServer(
    host: string,
    user: string,
    password: string,
    port = 22,
    options: { fromPeerSync?: boolean } = {},
): Promise<boolean> {
    if (loadSettings().peer && !options.fromPeerSync) {
        set({
            setup: {
                phase: "error",
                message: "This device syncs with your other devices directly. Use Move to a server under Sync devices instead.",
            },
        });
        return false;
    }

    set({ setup: { phase: "working", step: "connecting" } });

    try {
        const deviceName = await defaultDeviceName();
        const onStep = (step: string) => set({ setup: { phase: "working", step } });
        let request: Parameters<typeof sshConnect>[0] = {
            host: host.trim(),
            port,
            user: user.trim(),
            password,
            hostKey: null,
            wantPairingCode: true,
            deviceName,
        };

        let result: ConnectResult | null = null;
        while (!result) {
            try {
                result = await sshConnect(request, onStep);
            } catch (error) {
                if (!isSshError(error)) throw error;

                if (error.kind === "confirmHostKey" && error.fingerprint && !request.hostKey) {
                    // A server this computer doesn't know: nothing was sent
                    // to it yet. The user checks it's theirs first.
                    onStep("checkingIdentity");
                    if (!(await confirmHostKey(error.message))) {
                        set({ setup: { phase: "idle" } });
                        return false;
                    }
                    request = { ...request, hostKey: error.fingerprint };
                } else if (error.kind === "needsLibraryDir" && !request.libraryDir) {
                    // Not installed yet: nothing has changed on the server so far.
                    onStep("choosingLibrary");
                    const libraryDir = await askLibraryDir(error.suggested ?? "~/Music");
                    if (libraryDir === null) {
                        set({ setup: { phase: "idle" } });
                        return false;
                    }

                    lastLibraryDir = libraryDir;
                    request = { ...request, libraryDir };
                } else {
                    throw error;
                }

                onStep("connecting");
            }
        }

        lastLibraryDir = null;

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

        // Moving a peer-synced library here: the server's library from now on.
        mergeSettings(options.fromPeerSync ? { server: connection, peer: false, peerMoved: true } : { server: connection });
        set({
            connection,
            url: result.url,
            status: { kind: "online" },
            setup: { phase: "idle" },
            error: null,
        });

        if (result.updated || result.newerServer) announceUpdate(result);
        else notify("Server set up");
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

    // Moved here from peer sync and still telling the other devices: no
    // server, no move to tell them about. Closing it lets peer sync start
    // afresh.
    if (loadSettings().peerMoved) {
        const { finishMove } = await import("../peer/peer-session");
        await finishMove();
    }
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
        set({ info, devices, error: null });
        applyLibraryStatus(library);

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

/** Unpairs another device: its access to the server ends. */
export async function removeOtherDevice(id: string): Promise<boolean> {
    try {
        await (await serverClient()).removeDevice(id);
        set(state => ({
            devices: state.devices?.filter(d => d.id !== id) ?? null,
            error: null,
        }));
        return true;
    } catch (error) {
        handleError(error, "remove that device");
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

/**
 * Moves the server's music folder (asking where). Songs in the old folder
 * stay there; the server restarts and shows what's in the new one.
 */
export async function changeServerLibraryDir(): Promise<boolean> {
    const current = get().library?.libraryPath ?? get().info?.libraryPath ?? "";

    const path = await promptDialog({
        title: "Change the music folder",
        message:
            "The server will use the music in this folder, for example a mounted drive like /mnt/music. " +
            `Songs already in ${current || "the current folder"} stay there and aren't moved: move them yourself to keep them. ` +
            "The folder is created if it doesn't exist, and your account on the server must be able to write to it.",
        initialValue: current,
        maxLength: 4096,
        isValid: path => isServerFolderPath(path) && path !== current,
        confirmLabel: "Change folder",
    });
    if (path === null) return false;

    set({ status: { kind: "connecting", step: "movingLibrary" } });

    try {
        await invoke<string>("ssh_set_library_dir", { path });
        set({ status: { kind: "online" }, error: null });
        restartEvents();
        await refreshServer();
        await reloadLibrary();
        return true;
    } catch (error) {
        // Still connected unless the SSH session went away.
        const connected = await invoke<boolean>("ssh_connected").catch(() => false);
        if (connected) {
            set({ status: { kind: "online" }, error: `Couldn't change the music folder: ${describeServerError(error)}` });
            restartEvents();
        } else {
            set({ status: { kind: "online" } });
            connectionLost(describeServerError(error));
        }
        return false;
    }
}

/** Restarts the server over SSH (e.g. after its music drive was remounted). */
export async function restartServer(): Promise<boolean> {
    set({ status: { kind: "connecting", step: "restarting" } });

    try {
        await invoke("ssh_restart_server");
        set({ status: { kind: "online" }, error: null });
        restartEvents();
        await refreshServer();
        await reloadLibrary();
        return true;
    } catch (error) {
        const connected = await invoke<boolean>("ssh_connected").catch(() => false);
        if (connected) {
            set({ status: { kind: "online" }, error: `Couldn't restart the server: ${describeServerError(error)}` });
            restartEvents();
        } else {
            set({ status: { kind: "online" } });
            connectionLost(describeServerError(error));
        }
        return false;
    }
}

/** How long a warning that the music folder dropped out stays up. */
const FOLDER_PROBLEM_TOAST_MS = 12_000;

/**
 * A `library` event: the server's library status. Warns once when its
 * music folder stops being readable (e.g. a network drive dropped out).
 */
export function applyLibraryStatus(payload: unknown): void {
    const parsed = libraryStatusSchema.safeParse(payload);
    if (!parsed.success) return;

    const library = parsed.data;
    const before = get().library?.folderProblem ?? null;

    set({ library });

    if (library.folderProblem && !before) notify(library.folderProblem, FOLDER_PROBLEM_TOAST_MS);
}

// ---------- Songs saved on this device ----------

/** Applies the saved limit on the cache of played songs (null: automatic). */
export async function applyCacheLimit(): Promise<void> {
    const mb = loadSettings().cacheLimitMb;

    try {
        await invoke("server_cache_configure", { maxBytes: mb === null ? null : mb * 1024 * 1024 });
    } catch (error) {
        console.error(`Failed to set the song cache size: ${error}`);
    }
}

/** Tells the song cache which copies to fetch: originals, or smaller ones. */
export async function applySongQuality(): Promise<void> {
    try {
        await invoke("server_song_quality", { small: loadSettings().songQuality === "small" });
    } catch (error) {
        console.error(`Failed to set the song quality: ${error}`);
    }
}

/** Fetches songs from now on as they are, or as smaller copies (songs saved already stay). */
export async function setSongQuality(quality: SongQuality): Promise<void> {
    mergeSettings({ songQuality: quality });
    await applySongQuality();
}

/** Sets the limit on the cache of played songs, trimming it to fit. */
export async function setCacheLimit(mb: number | null): Promise<void> {
    mergeSettings({ cacheLimitMb: mb });
    await applyCacheLimit();
    // Trimming runs in the background; give it a moment before re-measuring.
    setTimeout(() => void loadCacheUsage(), 500);
}

/** Deletes the songs saved from playing (not kept songs or downloaded playlists). */
export async function clearSongCache(): Promise<void> {
    try {
        await invoke("server_cache_clear");
    } finally {
        await loadCacheUsage();
    }
}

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
