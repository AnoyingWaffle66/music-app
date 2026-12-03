import { create } from "zustand";
import type { ServerDeletedSong } from "@music/api-client";
import type { Track } from "@music/shared-types";
import { player } from "../playback/controller";
import { describeServerError, serverClient } from "../server/session";
import { notify } from "../ui/toast-store";
import { refreshLibrary } from "./library-store";

/**
 * Songs deleted from the server's library. Their files stay in the server's
 * trash for a while, so they can be put back; playlists and Liked keep
 * pointing at them for when they return.
 */

/** As the desktop says it: how long the server keeps deleted files. */
export const SERVER_TRASH_DAYS = 30;

interface DeletedState {
    /** Newest first. */
    songs: ServerDeletedSong[];
    loaded: boolean;
    /** Ids being deleted or restored right now. */
    busy: Set<string>;
}

export const useDeletedSongs = create<DeletedState>(() => ({ songs: [], loaded: false, busy: new Set() }));

function setBusy(id: string, busy: boolean): void {
    useDeletedSongs.setState(state => {
        const next = new Set(state.busy);
        if (busy) next.add(id);
        else next.delete(id);
        return { busy: next };
    });
}

function newestFirst(songs: ServerDeletedSong[]): ServerDeletedSong[] {
    return [...songs].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

export async function loadDeletedSongs(): Promise<void> {
    try {
        const songs = await (await serverClient()).deletedSongs();
        useDeletedSongs.setState({ songs: newestFirst(songs), loaded: true });
    } catch {
        // Offline: keep what's shown.
    }
}

/** Moves a song to the server's trash, for every device. */
export async function deleteSong(track: Track): Promise<void> {
    if (useDeletedSongs.getState().busy.has(track.id)) return;
    setBusy(track.id, true);
    try {
        const song = await (await serverClient()).deleteTrack(track.id);
        player.removeTrack(track.id);
        useDeletedSongs.setState(state => ({
            songs: newestFirst([song, ...state.songs.filter(other => other.id !== song.id)]),
        }));
        void refreshLibrary();
        notify(`Deleted “${track.title}”`);
    } catch (error) {
        notify(`Couldn't delete “${track.title}”: ${describeServerError(error)}`);
    } finally {
        setBusy(track.id, false);
    }
}

/** Puts a deleted song back from the server's trash. */
export async function restoreSong(song: ServerDeletedSong): Promise<void> {
    if (useDeletedSongs.getState().busy.has(song.id)) return;
    setBusy(song.id, true);
    try {
        await (await serverClient()).restoreDeletedSong(song.id);
        useDeletedSongs.setState(state => ({ songs: state.songs.filter(other => other.id !== song.id) }));
        void refreshLibrary();
        notify(`Restored “${song.title}”`);
    } catch (error) {
        notify(`Couldn't restore “${song.title}”: ${describeServerError(error)}`);
    } finally {
        setBusy(song.id, false);
    }
}

/** Takes a song off the list for good (and out of the trash). */
export async function forgetSong(song: ServerDeletedSong): Promise<void> {
    if (useDeletedSongs.getState().busy.has(song.id)) return;
    setBusy(song.id, true);
    try {
        await (await serverClient()).forgetDeletedSong(song.id);
        useDeletedSongs.setState(state => ({ songs: state.songs.filter(other => other.id !== song.id) }));
    } catch (error) {
        notify(`Couldn't remove “${song.title}”: ${describeServerError(error)}`);
    } finally {
        setBusy(song.id, false);
    }
}

export function forgetDeletedSongs(): void {
    useDeletedSongs.setState({ songs: [], loaded: false, busy: new Set() });
}
