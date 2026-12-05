import { File } from "expo-file-system";
import { create } from "zustand";
import { copyCollectionsOnce } from "@music/sync";
import { loadCollections, localUserStore, serverStore, syncCollections } from "../library/collections-store";
import { fileUri, relativeTo, scanFolder } from "../library/folder";
import { refreshLibrary, rescanFolder } from "../library/library-store";
import { syncDownloads } from "../offline/downloads";
import { settings } from "../settings";
import { describeServerError, serverClient, useSession } from "./session";

/**
 * Keeps the phone and the server in step, as the desktop does
 * (apps/desktop/src/server/sync.ts), with nothing to press. Runs whenever
 * the server (re)connects:
 *
 * 1. Changes to playlists and likes made offline are sent.
 * 2. If library copying is enabled, the phone's own playlists and likes
 *    are copied once and missing music-folder songs are uploaded.
 * 3. Songs of playlists marked for download are saved on the phone.
 *
 * Song ids come from the audio, so a song is the same on both sides.
 */

export interface SyncState {
    running: boolean;
    /** What's happening now, for Settings. */
    step: string | null;
    upload: { done: number; total: number } | null;
    error: string | null;
    /** Unix ms of the last complete sync. */
    syncedAt: number | null;
}

export const useSync = create<SyncState>(() => ({
    running: false,
    step: null,
    upload: null,
    error: null,
    syncedAt: null,
}));

const set = useSync.setState;

let running: Promise<void> | null = null;
let again = false;

/** Syncs now, or once more after the sync that's running. */
export function runSync(): Promise<void> {
    if (running) {
        again = true;
        return running;
    }

    running = (async () => {
        do {
            again = false;
            await sync();
        } while (again && online());
    })().finally(() => {
        running = null;
    });

    return running;
}

function online(): boolean {
    return settings().server !== null && useSession.getState().status.kind === "online";
}

function mayCopyLibrary(serverId: string): boolean {
    const server = settings().server;
    return server?.serverId === serverId && server.copyLocalLibrary !== false;
}

async function sync(): Promise<void> {
    const server = settings().server;
    if (!server || !online()) return;

    set({ running: true, error: null });
    try {
        set({ step: "Sending changes made offline…" });
        await syncCollections();

        if (mayCopyLibrary(server.serverId)) {
            set({ step: "Copying this phone's playlists and likes…" });
            if (await copyCollectionsOnce(server.serverId, localUserStore(), await serverClient())) {
                // The load just before would be reused otherwise, without them.
                serverStore()?.invalidate();
                await loadCollections();
            }
        }

        set({ step: "Loading the library…" });
        await refreshLibrary();

        if (mayCopyLibrary(server.serverId)) await uploadMissingSongs(server.serverId);

        set({ step: "Saving downloaded playlists…" });
        await syncDownloads();

        set({ syncedAt: Date.now() });
    } catch (error) {
        set({ error: describeServerError(error) });
    } finally {
        set({ running: false, step: null, upload: null });
    }
}

/** Uploads the music folder's songs the server doesn't have, keeping their folders. */
async function uploadMissingSongs(serverId: string): Promise<void> {
    const folder = settings().musicFolder;
    if (!folder) return;

    const client = await serverClient();
    const [local, listing] = await Promise.all([scanFolder().then(data => data.tracks), client.library()]);
    const onServer = new Set(listing.tracks.map(track => track.id));
    const missing = local.filter(track => !onServer.has(track.id));
    if (missing.length === 0) return;

    const failures: string[] = [];
    set({ step: "Uploading this phone's songs…", upload: { done: 0, total: missing.length } });

    for (const [index, track] of missing.entries()) {
        if (!online() || !mayCopyLibrary(serverId)) break;
        const relativePath = relativeTo(folder, track.uri);
        try {
            const result = await new File(fileUri(track.uri)).upload(client.libraryUploadUrl(relativePath), {
                httpMethod: "PUT",
                headers: { ...client.authHeaders(), "Content-Type": "application/octet-stream" },
            });
            if (result.status !== 200 && result.status !== 201) failures.push(`${relativePath}: HTTP ${result.status}`);
        } catch (error) {
            failures.push(`${relativePath}: ${describeServerError(error)}`);
        }
        set({ upload: { done: index + 1, total: missing.length } });
    }

    if (failures.length > 0) console.warn(`${failures.length} song(s) couldn't be uploaded:`, failures);
    await rescanFolder();
    await refreshLibrary();
}
