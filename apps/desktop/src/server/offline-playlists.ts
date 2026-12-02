import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import { hasServer, loadSettings, mergeSettings } from "../settings";
import { isServerTrack, useLibraryStore } from "../stores/library-store";
import { useCollectionsStore } from "../stores/collections-store";
import { isConnected } from "./server-session";

/**
 * Downloaded playlists: the songs of playlists (and Liked Songs) the user
 * marks for download are kept on this device, so they play without a
 * connection. They're saved in the background, and kept current as the
 * playlists change.
 */

/** Stands for Liked Songs among downloaded playlist ids. */
export const LIKED_DOWNLOAD_ID = "liked";

/** Playlist changes come in bursts (an import); wait for them to settle. */
const RESYNC_DELAY_MS = 3000;

interface OfflineState {
    downloaded: Set<string>;
    /** Saving songs: how far along. */
    progress: { done: number; total: number } | null;
    /** Offline: the songs that can play (null while connected: all can). */
    available: Set<string> | null;
}

export const useOfflineStore = create<OfflineState>(() => ({
    downloaded: new Set(loadSettings().downloadedPlaylists),
    progress: null,
    available: null,
}));

const set = useOfflineStore.setState;
const get = useOfflineStore.getState;

export function useIsDownloaded(id: string): boolean {
    return useOfflineStore(state => state.downloaded.has(id));
}

export function toggleDownload(id: string): void {
    const downloaded = new Set(get().downloaded);

    if (downloaded.has(id)) downloaded.delete(id);
    else downloaded.add(id);

    set({ downloaded });
    mergeSettings({ downloadedPlaylists: [...downloaded] });
    void syncDownloads();
}

/** The server songs that downloaded playlists contain. */
function downloadedSongs(): Track[] {
    const { downloaded } = get();
    const { playlists, likedTracks } = useCollectionsStore.getState();
    const { byId } = useLibraryStore.getState();
    const ids = new Set<string>();

    for (const playlist of playlists) {
        if (downloaded.has(playlist.id)) playlist.entries.forEach(entry => ids.add(entry.trackId));
    }

    if (downloaded.has(LIKED_DOWNLOAD_ID)) likedTracks.forEach(like => ids.add(like.trackId));

    return [...ids].flatMap(id => {
        const track = byId.get(id);
        return track && isServerTrack(track) ? [track] : [];
    });
}

let running: Promise<void> | null = null;
let again = false;

/**
 * Saves the songs of downloaded playlists that aren't saved yet, and
 * releases the ones no longer in any. Needs the connection; offline it
 * only updates which songs can play.
 */
export function syncDownloads(): Promise<void> {
    if (running) {
        again = true;
        return running;
    }

    running = pinSongs().finally(() => {
        running = null;
        if (again) {
            again = false;
            void syncDownloads();
        }
    });

    return running;
}

async function pinSongs(): Promise<void> {
    if (!hasServer()) return;

    if (isConnected()) {
        const uris = downloadedSongs().map(track => track.uri);
        const stop = await listen<{ done: number; total: number }>("pin:progress", event =>
            set({ progress: event.payload.done < event.payload.total ? event.payload : null })
        );

        try {
            await invoke("server_pin_sync", { uris });
        } catch (error) {
            console.warn(`Couldn't save downloaded playlists: ${error}`);
        } finally {
            stop();
            set({ progress: null });
        }
    }

    await refreshAvailability();
}

/** Offline: which server songs can play. Connected: all of them. */
export async function refreshAvailability(): Promise<void> {
    if (!useLibraryStore.getState().offline) {
        set({ available: null });
        return;
    }

    try {
        set({ available: new Set(await invoke<string[]>("server_offline_ids")) });
    } catch {
        set({ available: null });
    }
}

/** Whether `track` can't play right now (offline, and not saved here). */
export function useUnplayableOffline(track: Track | null): boolean {
    return useOfflineStore(state =>
        Boolean(track && state.available && isServerTrack(track) && !state.available.has(track.id))
    );
}

// Playlists change (here, on other devices, by an import): keep downloads current.
let resync: ReturnType<typeof setTimeout> | null = null;

useCollectionsStore.subscribe((state, previous) => {
    if (state.playlists === previous.playlists && state.likedTracks === previous.likedTracks) return;
    if (get().downloaded.size === 0) return;

    if (resync) clearTimeout(resync);
    resync = setTimeout(() => {
        resync = null;
        void syncDownloads();
    }, RESYNC_DELAY_MS);
});

useLibraryStore.subscribe((state, previous) => {
    if (state.offline !== previous.offline) void refreshAvailability();
});
