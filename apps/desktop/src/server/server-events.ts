import { invoke } from "@tauri-apps/api/core";
import type { DownloadUpdate, Track } from "@music/shared-types";
import { hasServer } from "../settings";
import { connectionLost, serverClient, useServerSession } from "./server-session";

/**
 * Live updates from the paired server (see apps/server/src/events.rs):
 * download and re-download progress, and changes other devices make to the
 * songs, playlists and likes. Connected only in server mode; reconnects
 * with backoff, and catches up on everything after each (re)connect.
 */

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** Library events come in bursts (a scan, an album upload). */
const LIBRARY_RELOAD_DELAY_MS = 500;

interface ServerEvent {
    type: string;
    payload?: unknown;
}

let socket: WebSocket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = RETRY_MIN_MS;
let libraryTimer: ReturnType<typeof setTimeout> | null = null;
let myDeviceId: string | null = null;
/** Bumped on every (re)start, so a stale socket's events are ignored. */
let generation = 0;

function wanted(): boolean {
    return hasServer() && useServerSession.getState().url !== null;
}

function reloadLibrarySoon(): void {
    if (libraryTimer) clearTimeout(libraryTimer);

    libraryTimer = setTimeout(() => {
        libraryTimer = null;
        void import("../stores/library-store").then(({ useLibraryStore }) => useLibraryStore.getState().refreshQuietly());
    }, LIBRARY_RELOAD_DELAY_MS);
}

async function reloadCollections(): Promise<void> {
    const { refreshCollectionsQuietly } = await import("../stores/collections-store");
    await refreshCollectionsQuietly();
}

async function reloadImports(): Promise<void> {
    const { loadImportsFor } = await import("../spotify/import-store");
    await loadImportsFor("server");
}

async function reloadDeletedSongs(): Promise<void> {
    const { refreshDeletedSongs } = await import("../stores/deleted-songs-store");
    await refreshDeletedSongs();
}

/** Everything that may have changed while not listening. */
function catchUp(): void {
    reloadLibrarySoon();
    void reloadCollections();
    void reloadDeletedSongs();
    void reloadImports();
    void import("./playback-sync").then(({ loadDevices }) => loadDevices());
}

async function handle(event: ServerEvent): Promise<void> {
    switch (event.type) {
        case "ready":
            myDeviceId = (event.payload as { deviceId?: string })?.deviceId ?? null;
            retryDelay = RETRY_MIN_MS;
            catchUp();
            return;

        case "download": {
            const { applyServerDownloadUpdate } = await import("../online/download-store");
            applyServerDownloadUpdate(event.payload as DownloadUpdate);
            return;
        }

        case "redownload": {
            const { applyRedownloadUpdate } = await import("../track-edit-actions");
            applyRedownloadUpdate(event.payload as Parameters<typeof applyRedownloadUpdate>[0]);
            return;
        }

        case "redownloadDone": {
            const { oldId, track } = event.payload as { oldId: string; track: Track };
            const { applyServerRedownloadDone } = await import("../track-edit-actions");
            await applyServerRedownloadDone(oldId, track);
            return;
        }

        case "cover": {
            const { trackId } = event.payload as { trackId: string };
            const { applyServerCoverChange } = await import("../track-edit-actions");
            await applyServerCoverChange(trackId);
            return;
        }

        case "library":
            reloadLibrarySoon();
            return;

        case "collections": {
            // This device already shows its own changes.
            const by = (event.payload as { by?: string | null })?.by;
            if (by && by === myDeviceId) return;
            await reloadCollections();
            return;
        }

        case "deletedSongs":
            await reloadDeletedSongs();
            return;

        case "spotifyImport": {
            const { applyServerImportEvent } = await import("../spotify/import-store");
            applyServerImportEvent(event.payload as Parameters<typeof applyServerImportEvent>[0]);
            return;
        }

        case "playback": {
            const { applyPlaybackEvent } = await import("./playback-sync");
            applyPlaybackEvent(event.payload as Parameters<typeof applyPlaybackEvent>[0]);
            return;
        }

        case "presence": {
            const { applyPresenceEvent } = await import("./playback-sync");
            applyPresenceEvent(event.payload as Parameters<typeof applyPresenceEvent>[0]);
            return;
        }

        case "command": {
            const { applyCommandEvent } = await import("./playback-sync");
            applyCommandEvent(event.payload as Parameters<typeof applyCommandEvent>[0], myDeviceId);
            return;
        }

        case "history": {
            const { refreshHistory } = await import("./history-store");
            refreshHistory();
            return;
        }

        case "serverRemoved": {
            // Another device removed the server: forget it here too.
            const by = (event.payload as { by?: string })?.by;
            if (by === myDeviceId) return;

            const { forgetServerData } = await import("./remove-server");
            const server = (await import("../settings")).loadSettings().server;
            stopServerEvents();
            if (server) await forgetServerData(server.serverId);

            const { notify } = await import("../stores/ui-store");
            notify("The server was removed from another device. This app now uses its own music folder.");
            return;
        }

        case "resync":
            catchUp();
            return;

        case "unauthorized":
            // The server forgot this device: reconnecting pairs it again.
            stopServerEvents();
            connectionLost("The server asked this device to pair again.");
            return;
    }
}

function scheduleRetry(): void {
    if (retryTimer || !wanted()) return;

    retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
    }, retryDelay);

    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

async function connect(): Promise<void> {
    if (!wanted() || socket) return;

    const mine = ++generation;
    let url: string;
    let token: string | null;

    try {
        const client = await serverClient();
        url = client.eventsUrl();
        token = client.deviceToken;
    } catch {
        scheduleRetry();
        return;
    }

    if (mine !== generation || !token) return;

    const ws = new WebSocket(url);
    socket = ws;

    ws.onopen = () => ws.send(JSON.stringify({ token }));

    ws.onmessage = message => {
        if (mine !== generation) return;

        try {
            void handle(JSON.parse(String(message.data)) as ServerEvent).catch(error =>
                console.error(`Server event failed: ${error}`)
            );
        } catch {
            // Not JSON: ignore.
        }
    };

    ws.onclose = () => {
        if (socket === ws) socket = null;
        if (mine !== generation) return;

        // The SSH connection behind the tunnel may be gone: if so, reconnect
        // it (which restarts these events); else just retry the socket.
        void invoke<boolean>("ssh_connected").then(up => {
            if (up) scheduleRetry();
            else connectionLost();
        });
    };

    // An error is followed by close, which retries.
    ws.onerror = () => {};
}

/** Connects when the settings call for it (server mode); else disconnects. */
export function startServerEvents(): void {
    if (!wanted()) {
        stopServerEvents();
        return;
    }

    void connect();
}

export function stopServerEvents(): void {
    generation++;
    myDeviceId = null;

    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryDelay = RETRY_MIN_MS;

    const current = socket;
    socket = null;
    current?.close();
}

/** Reconnects from scratch (e.g. after pairing again or switching mode). */
export function restartServerEvents(): void {
    stopServerEvents();
    startServerEvents();
}
