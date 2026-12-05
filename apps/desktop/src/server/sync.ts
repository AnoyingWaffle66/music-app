import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import { scanMusicFolder } from "../music-library";
import { loadSettings } from "../settings";
import { loadOutbox } from "@music/sync";
import { describeServerError, isConnected, serverClient } from "./server-session";

/**
 * Keeps this device and the server in step, with nothing to press. Runs
 * whenever the server (re)connects:
 *
 * 1. Changes to playlists and likes made offline are sent.
 * 2. If library copying is enabled, this device's own playlists and likes
 *    are copied once and missing music-folder songs are uploaded.
 * 3. Songs of playlists marked for download are saved on this device.
 */

export interface SyncState {
    running: boolean;
    /** What's happening now, for Settings. */
    step: string | null;
    upload: { done: number; total: number } | null;
    /** Playlist and like changes waiting for the server. */
    pending: number;
    error: string | null;
    /** Unix ms of the last complete sync. */
    syncedAt: number | null;
}

export const useSyncStore = create<SyncState>(() => ({
    running: false,
    step: null,
    upload: null,
    pending: 0,
    error: null,
    syncedAt: null,
}));

const set = useSyncStore.setState;

/** Counts the queued offline changes again (after one is made). */
export function updatePending(): void {
    const server = loadSettings().server;
    set({ pending: server ? loadOutbox(server.serverId).length : 0 });
}

window.addEventListener("music-outbox-changed", updatePending);

let running: Promise<void> | null = null;
let again = false;

/** Syncs now (or once more after the sync that's running). */
export function runSync(): Promise<void> {
    if (running) {
        again = true;
        return running;
    }

    running = sync().finally(() => {
        running = null;
        if (again) {
            again = false;
            void runSync();
        }
    });

    return running;
}

async function sync(): Promise<void> {
    const server = loadSettings().server;
    if (!server || !isConnected()) return;

    set({ running: true, error: null });

    try {
        set({ step: "Sending changes made offline…" });
        await sendOfflineChanges();

        if (mayCopyLibrary(server.serverId)) {
            set({ step: "Copying this device's playlists and likes…" });
            await copyCollectionsOnce(server.serverId);

            set({ step: "Uploading this device's songs…" });
            await uploadMissingSongs(server.serverId);
        }

        set({ step: "Saving downloaded playlists…" });
        const { syncDownloads } = await import("./offline-playlists");
        await syncDownloads();

        set({ syncedAt: Date.now() });
    } catch (error) {
        set({ error: describeServerError(error) });
    } finally {
        set({ running: false, step: null, upload: null });
        updatePending();
    }
}

function mayCopyLibrary(serverId: string): boolean {
    const server = loadSettings().server;
    return server?.serverId === serverId && server.copyLocalLibrary !== false;
}

async function sendOfflineChanges(): Promise<void> {
    const { currentUserLibraryStore, refreshCollectionsQuietly } = await import("../stores/collections-store");
    const { ServerUserLibraryStore } = await import("@music/sync");
    const store = currentUserLibraryStore();

    if (store instanceof ServerUserLibraryStore && store.pending() > 0) {
        await store.flush();
        await refreshCollectionsQuietly();
    }
}

/** This device's own playlists and likes, copied once per server. */
async function copyCollectionsOnce(serverId: string): Promise<void> {
    const { createLocalUserLibraryStore } = await import("../user-library/session");
    const { copyCollectionsOnce: copyOnce } = await import("@music/sync");
    if (!mayCopyLibrary(serverId)) return;
    const copied = await copyOnce(serverId, createLocalUserLibraryStore(), await serverClient());

    if (copied) {
        const { refreshCollectionsQuietly } = await import("../stores/collections-store");
        await refreshCollectionsQuietly();
    }
}

/** `path` relative to `folder`, with `/`. */
export function relativeTo(folder: string, path: string): string {
    const prefix = folder.replace(/[\\/]+$/, "");
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return rest.replace(/^[\\/]+/, "").replace(/\\/g, "/");
}

interface UploadProgress {
    done: number;
    total: number;
}

interface UploadSummary {
    uploaded: number;
    existing: number;
    failures: { relativePath: string; error: string }[];
}

/** Uploads the music folder's songs the server doesn't have, keeping their folders. */
async function uploadMissingSongs(serverId: string): Promise<void> {
    if (!mayCopyLibrary(serverId)) return;
    const folder = loadSettings().musicFolder;
    if (!folder) return;

    const [local, listing] = await Promise.all([scanMusicFolder(folder).then(data => data.tracks), (await serverClient()).library()]);
    const onServer = new Set(listing.tracks.map(track => track.id));
    const missing = local
        .filter((track: Track) => !onServer.has(track.id))
        .map(track => ({ path: track.uri, relativePath: relativeTo(folder, track.uri) }));

    if (missing.length === 0) return;

    set({ upload: { done: 0, total: missing.length } });
    const stop = await listen<UploadProgress>("upload:update", event => {
        set({ upload: { done: event.payload.done, total: event.payload.total } });
    });

    try {
        if (!mayCopyLibrary(serverId)) return;
        const summary = await invoke<UploadSummary>("server_upload", { files: missing });

        if (summary.failures.length > 0) {
            console.warn(`${summary.failures.length} song(s) couldn't be uploaded:`, summary.failures);
        }
    } finally {
        stop();
    }

    const { useLibraryStore } = await import("../stores/library-store");
    await useLibraryStore.getState().refreshQuietly();
}
