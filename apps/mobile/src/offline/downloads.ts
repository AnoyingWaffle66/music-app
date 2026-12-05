import { create } from "zustand";
import type { Track } from "@music/shared-types";
import { useCollections } from "../library/collections-store";
import { useLibrary } from "../library/library-store";
import { keepSong, keptSongIds, releaseKeptSongs } from "../playback/song-cache";
import { settings, updateSettings } from "../settings";
import { isPeerMode, peerOnline } from "../peer/peer-session";
import { useSession } from "../server/session";

/** Whether songs can be fetched now: from the server, or from another device. */
function canFetch(): boolean {
    return useSession.getState().status.kind === "online" || (isPeerMode() && peerOnline());
}

/**
 * Playlists (and single songs) kept on the phone to play without the server. "liked" stands
 * for Liked Songs. Songs are fetched one at a time whenever the server can
 * be reached, and let go of when no downloaded playlist has them any more.
 */

export const LIKED_DOWNLOAD_ID = "liked";

interface OfflineState {
    /** Songs on the phone for offline playlists. */
    kept: Set<string>;
    /** While fetching: how many of how many. */
    progress: { done: number; total: number } | null;
}

export const useOffline = create<OfflineState>(() => ({
    kept: keptSongIds(),
    progress: null,
}));

/** The song ids the downloaded playlists need. */
function wantedIds(): Set<string> {
    const downloaded = new Set(settings().downloadedPlaylists);
    const { playlists, likedTracks } = useCollections.getState();
    const ids = new Set<string>(settings().keptSongs);

    if (downloaded.has(LIKED_DOWNLOAD_ID)) likedTracks.forEach(like => ids.add(like.trackId));
    for (const playlist of playlists) {
        if (downloaded.has(playlist.id)) playlist.entries.forEach(entry => ids.add(entry.trackId));
    }
    return ids;
}

let running: Promise<void> | null = null;
let again = false;

/** Fetches what's missing and lets go of what's no longer wanted. */
export function syncDownloads(): Promise<void> {
    if (running) {
        again = true;
        return running;
    }

    running = (async () => {
        do {
            again = false;
            // Only with the playlists loaded, or every song would be let go.
            if (useCollections.getState().status !== "ready") return;

            const wanted = wantedIds();
            releaseKeptSongs(wanted);
            useOffline.setState({ kept: keptSongIds() });

            if (!canFetch()) return;

            const { byId } = useLibrary.getState();
            const kept = useOffline.getState().kept;
            const missing = [...wanted]
                .filter(id => !kept.has(id))
                .map(id => byId.get(id))
                .filter((t): t is Track => !!t);
            if (missing.length === 0) continue;

            let done = 0;
            useOffline.setState({ progress: { done, total: missing.length } });

            for (const track of missing) {
                if (again || !canFetch()) break;
                try {
                    await keepSong(track);
                    useOffline.setState(state => ({
                        kept: new Set(state.kept).add(track.id),
                    }));
                } catch (error) {
                    console.warn(`Couldn't download “${track.title}”: ${error}`);
                }
                done++;
                useOffline.setState({ progress: { done, total: missing.length } });
            }
            useOffline.setState({ progress: null });
        } while (again);
    })().finally(() => {
        running = null;
        useOffline.setState({ progress: null });
    });

    return running;
}

export function isDownloaded(playlistId: string): boolean {
    return settings().downloadedPlaylists.includes(playlistId);
}

export function toggleDownload(playlistId: string): void {
    const current = settings().downloadedPlaylists;
    updateSettings({
        downloadedPlaylists: current.includes(playlistId) ? current.filter(id => id !== playlistId) : [...current, playlistId],
    });
    void syncDownloads();
}

/** Keeps one song on the phone, or lets it go (unless a downloaded playlist has it). */
export function toggleKeepSong(trackId: string): void {
    const current = settings().keptSongs;
    updateSettings({
        keptSongs: current.includes(trackId) ? current.filter(id => id !== trackId) : [...current, trackId],
    });
    void syncDownloads();
}
