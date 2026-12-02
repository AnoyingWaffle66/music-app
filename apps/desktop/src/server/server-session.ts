import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import {
    ApiClient,
    ApiError,
    normalizeServerUrl,
    type LibraryStatus,
    type PairingCode,
    type ServerDevice,
    type ServerHealth,
    type ServerInfo,
    type ServerSettings,
    type ServerSettingsPatch,
} from "@music/api-client";
import type { DownloaderStatus, Track } from "@music/shared-types";
import { scanMusicFolder } from "../music-library";
import { notify } from "../stores/ui-store";
import { loadSettings, mergeSettings, type LibraryMode, type ServerConnection } from "../settings";

const BYTES_PER_GB = 1024 ** 3;
const SCAN_POLL_MS = 1000;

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
    libraryMode: LibraryMode;
    /** The server's own settings, once loaded. */
    settings: ServerSettings | null;
    library: LibraryStatus | null;
    cacheUsage: { bytes: number; files: number } | null;
    /** yt-dlp and friends on the server, once loaded. */
    tools: DownloaderStatus | null;
    upload: UploadState;
    copyCollections: CopyCollectionsState;
}

export type CopyCollectionsState =
    | { phase: "idle" }
    | { phase: "copying" }
    | { phase: "done"; imported: number; skipped: number; likes: number }
    | { phase: "error"; message: string };

export interface UploadFile {
    path: string;
    relativePath: string;
}

export interface UploadProgress {
    done: number;
    total: number;
    uploaded: number;
    existing: number;
    failed: number;
    current: string | null;
}

export interface UploadSummary {
    uploaded: number;
    existing: number;
    failures: { relativePath: string; error: string }[];
    cancelled: boolean;
}

export type UploadState =
    | { phase: "idle" }
    | { phase: "checking" }
    /** `missing`: local songs the server doesn't have, out of `local`. */
    | { phase: "ready"; missing: UploadFile[]; local: number }
    | { phase: "uploading"; progress: UploadProgress }
    | { phase: "done"; summary: UploadSummary }
    | { phase: "error"; message: string };

/** Module-level so the state survives leaving Settings. */
export const useServerSession = create<ServerSessionState>(() => ({
    connection: loadSettings().server,
    status: { kind: "unknown" },
    info: null,
    devices: null,
    pairingCode: null,
    error: null,
    libraryMode: loadSettings().libraryMode,
    settings: null,
    library: null,
    cacheUsage: null,
    tools: null,
    upload: { phase: "idle" },
    copyCollections: { phase: "idle" },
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

    await syncActiveServer();
    restartEvents();
    void refreshServer();
}

// ---------- While paired ----------

function forgetLocally(): void {
    const connection = get().connection;
    const wasServerMode = get().libraryMode === "server";

    mergeSettings({ server: null, libraryMode: "local" });
    set({
        connection: null,
        status: { kind: "unknown" },
        info: null,
        devices: null,
        pairingCode: null,
        error: null,
        libraryMode: "local",
        settings: null,
        library: null,
        upload: { phase: "idle" },
    });

    void syncActiveServer();
    if (wasServerMode) void applyLibraryMode();
    restartEvents();

    if (connection) {
        void deleteToken(connection.serverId).catch(error =>
            console.error(`Failed to remove server token: ${error}`)
        );
    }
}

/** Loads the songs, playlists, likes and Spotify connection for the current library mode. */
async function applyLibraryMode(): Promise<void> {
    const { switchCollectionsToCurrentMode } = await import("../stores/collections-store");
    const { resetSpotifySession } = await import("../spotify/spotify-session");

    resetSpotifySession();
    await Promise.all([reloadLibrary(), switchCollectionsToCurrentMode()]);
}

async function reloadLibrary(): Promise<void> {
    const { useLibraryStore } = await import("../stores/library-store");

    try {
        await useLibraryStore.getState().refresh();
    } catch (error) {
        console.error(`Failed to load the library: ${describeServerError(error)}`);
    }
}

/**
 * Tells the native side which server songs are fetched from, and how big
 * the song cache may grow. Call at startup and after pairing changes.
 */
export async function syncActiveServer(): Promise<void> {
    const settings = loadSettings();

    try {
        await invoke("server_set_active", {
            url: settings.server?.url ?? null,
            serverId: settings.server?.serverId ?? null,
        });
        await invoke("server_cache_configure", { maxBytes: Math.round(settings.serverCacheMaxGb * BYTES_PER_GB) });
    } catch (error) {
        console.error(`Failed to set up server playback: ${error}`);
    }
}

/** Plays the server's library on this device, or the local music folder. */
export async function setLibraryMode(mode: LibraryMode): Promise<void> {
    if (mode === get().libraryMode) return;

    mergeSettings({ libraryMode: mode });
    set({ libraryMode: mode });
    restartEvents();
    await applyLibraryMode();
}

/** The server no longer accepts this device (it was removed elsewhere). */
export function markRevoked(): void {
    set({ status: { kind: "revoked" }, info: null, devices: null, pairingCode: null, error: null });
}

/** Reconnects live updates to match the current mode and pairing. */
function restartEvents(): void {
    void import("./server-events").then(events => events.restartServerEvents());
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

        const [info, devices, settings, library] = await Promise.all([
            client.info(),
            client.devices(),
            client.settings(),
            client.libraryStatus(),
        ]);

        if (info.name !== connection.serverName) {
            const updated = { ...connection, serverName: info.name };
            mergeSettings({ server: updated });
            set({ connection: updated });
        }

        set({ status: { kind: "online", latencyMs, version: health.version }, info, devices, settings, library });

        if (library.scanning) void waitForScan();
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

// ---------- The server's library ----------

/**
 * Saves server settings. Resolves with the field and message of a
 * validation error (to show by its input), or null when saved.
 */
export async function updateServerSettings(
    patch: ServerSettingsPatch
): Promise<{ field: string | null; message: string } | null> {
    try {
        const client = await serverClient();
        const settings = await client.updateSettings(patch);
        set({ settings, error: null });

        // Changing the folder starts a scan on the server.
        if ("libraryPath" in patch) {
            set({ library: await client.libraryStatus() });
            void waitForScan();
        }

        return null;
    } catch (error) {
        if (error instanceof ApiError && error.kind === "invalid") {
            return { field: error.field ?? null, message: error.message };
        }

        handleError(error, "save the server settings");
        return { field: null, message: describeServerError(error) };
    }
}

let watchingScan = false;

/** Follows a server scan to its end, then reloads the songs in server mode. */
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

        if (get().libraryMode === "server") await reloadLibrary();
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

/** Subfolders of `path` on the server (the drives when null). */
export async function listServerFolders(path: string | null) {
    return (await serverClient()).listDirs(path);
}

// ---------- Offline cache ----------

export async function loadCacheUsage(): Promise<void> {
    try {
        set({ cacheUsage: await invoke<{ bytes: number; files: number }>("server_cache_usage") });
    } catch (error) {
        console.error(`Failed to read the song cache: ${error}`);
    }
}

export async function clearCache(): Promise<void> {
    await invoke("server_cache_clear");
    await loadCacheUsage();
}

export async function setCacheLimit(gigabytes: number): Promise<void> {
    mergeSettings({ serverCacheMaxGb: gigabytes });
    await invoke("server_cache_configure", { maxBytes: Math.round(gigabytes * BYTES_PER_GB) });
    // Trimming runs in the background; give it a moment.
    setTimeout(() => void loadCacheUsage(), 500);
}

// ---------- Uploading this device's songs ----------

/** `path` relative to `folder`, with `/`. */
function relativeTo(folder: string, path: string): string {
    const prefix = folder.replace(/[\\/]+$/, "");
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return rest.replace(/^[\\/]+/, "").replace(/\\/g, "/");
}

/** Finds the songs in this device's music folder that the server lacks. */
export async function findSongsToUpload(): Promise<void> {
    const folder = loadSettings().musicFolder;

    if (!folder) {
        set({ upload: { phase: "error", message: "This device has no music folder to upload from." } });
        return;
    }

    set({ upload: { phase: "checking" } });

    try {
        const [local, listing] = await Promise.all([
            scanMusicFolder(folder),
            (await serverClient()).library(),
        ]);
        const onServer = new Set(listing.tracks.map(track => track.id));
        const missing = local
            .filter((track: Track) => !onServer.has(track.id))
            .map(track => ({ path: track.uri, relativePath: relativeTo(folder, track.uri) }));

        set({ upload: { phase: "ready", missing, local: local.length } });
    } catch (error) {
        set({ upload: { phase: "error", message: describeServerError(error) } });
    }
}

export async function startUpload(): Promise<void> {
    const upload = get().upload;
    if (upload.phase !== "ready" || upload.missing.length === 0) return;

    const files = upload.missing;
    const empty: UploadProgress = { done: 0, total: files.length, uploaded: 0, existing: 0, failed: 0, current: null };
    set({ upload: { phase: "uploading", progress: empty } });

    const stop = await listen<UploadProgress>("upload:update", event => {
        if (get().upload.phase === "uploading") set({ upload: { phase: "uploading", progress: event.payload } });
    });

    try {
        const summary = await invoke<UploadSummary>("server_upload", { files });
        set({ upload: { phase: "done", summary } });
    } catch (error) {
        set({ upload: { phase: "error", message: String(error) } });
    } finally {
        stop();
        void refreshServer();
        if (get().libraryMode === "server") void reloadLibrary();
    }
}

export function cancelUpload(): void {
    void invoke("server_upload_cancel");
}

export function resetUpload(): void {
    set({ upload: { phase: "idle" } });
}

// ---------- Copying this device's playlists and likes ----------

/** Playlists per request, and likes per request: keeps each under the server's size limit. */
const PLAYLISTS_PER_REQUEST = 20;
const LIKES_PER_REQUEST = 5000;

/**
 * Copies this device's own playlists and likes to the server. Playlists
 * keep their ids, so copying twice doesn't duplicate them; likes keep their
 * dates. Songs are matched by their audio, so entries point at the same
 * songs on the server (songs the server lacks show as unavailable until
 * they're uploaded).
 */
export async function copyCollectionsToServer(): Promise<void> {
    set({ copyCollections: { phase: "copying" } });

    try {
        const { createLocalUserLibraryStore } = await import("../user-library/session");
        const local = createLocalUserLibraryStore();
        const [playlists, likes] = await Promise.all([local.listPlaylists(), local.listLikedTracks()]);
        const client = await serverClient();

        let imported = 0;
        let skipped = 0;

        for (let i = 0; i < playlists.length; i += PLAYLISTS_PER_REQUEST) {
            const result = await client.importPlaylists(playlists.slice(i, i + PLAYLISTS_PER_REQUEST));
            imported += result.imported;
            skipped += result.skipped;
        }

        for (let i = 0; i < likes.length; i += LIKES_PER_REQUEST) {
            await client.importLikes(likes.slice(i, i + LIKES_PER_REQUEST));
        }

        set({ copyCollections: { phase: "done", imported, skipped, likes: likes.length } });

        if (get().libraryMode === "server") {
            const { refreshCollectionsQuietly } = await import("../stores/collections-store");
            await refreshCollectionsQuietly();
        }
    } catch (error) {
        set({ copyCollections: { phase: "error", message: describeServerError(error) } });
    }
}

export function resetCopyCollections(): void {
    set({ copyCollections: { phase: "idle" } });
}

// ---------- yt-dlp on the server ----------

export async function loadTools(): Promise<void> {
    try {
        set({ tools: await (await serverClient()).tools() });
    } catch (error) {
        handleError(error, "check yt-dlp on the server");
    }
}

export async function updateTools(): Promise<void> {
    try {
        set({ tools: await (await serverClient()).updateTools(), error: null });
        notify("yt-dlp is up to date");
    } catch (error) {
        handleError(error, "update yt-dlp on the server");
    }
}
