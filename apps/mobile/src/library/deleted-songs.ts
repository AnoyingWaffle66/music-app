import { create } from "zustand";
import type { ServerDeletedSong } from "@music/api-client";
import type { Track } from "@music/shared-types";
import * as Core from "../../modules/music-core";
import { player } from "../playback/controller";
import { readJson, writeJson } from "../platform/storage";
import { describeServerError, serverClient } from "../server/session";
import { settings } from "../settings";
import { notify } from "../ui/toast-store";
import { folderPath } from "./folder";
import { refreshLibrary } from "./library-store";

/**
 * Deleted songs. Playlists and Liked keep pointing at them for when they
 * return.
 *
 * - With a server: deleted from its library, for every device; their files
 *   stay in the server's trash for a while, so they can be put back.
 * - Without one: songs of the music folder, moved to Android's trash (after
 *   Android's own question), which keeps them for 30 days too. The list is
 *   kept on the phone (`music-deleted-songs`, as on the desktop).
 */

/** As the desktop says it: how long the server keeps deleted files (Android's trash too). */
export const SERVER_TRASH_DAYS = 30;

/** A song deleted from the music folder; `trashUri` restores it from Android's trash. */
export type DeletedSong = ServerDeletedSong & { trashUri?: string };

const LOCAL_KEY = "music-deleted-songs";

function localList(): DeletedSong[] {
    return readJson<DeletedSong[]>(LOCAL_KEY, []);
}

function saveLocal(songs: DeletedSong[]): void {
    writeJson(LOCAL_KEY, songs);
}

function onServer(): boolean {
    return settings().server !== null;
}

interface DeletedState {
    /** Newest first. */
    songs: DeletedSong[];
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

function newestFirst(songs: DeletedSong[]): DeletedSong[] {
    return [...songs].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

export async function loadDeletedSongs(): Promise<void> {
    if (!onServer()) {
        useDeletedSongs.setState({ songs: newestFirst(localList()), loaded: true });
        return;
    }
    try {
        const songs = await (await serverClient()).deletedSongs();
        useDeletedSongs.setState({ songs: newestFirst(songs), loaded: true });
    } catch {
        // Offline: keep what's shown.
    }
}

/** Moves a folder song to Android's trash (Android asks first). */
async function deleteFromFolder(track: Track): Promise<void> {
    const path = folderPath(track.id);
    if (!path) throw new Error("It isn't in the music folder");

    const uris = await Core.trash([path]);
    if (!uris) return; // The user said no.

    player.removeTrack(track.id);
    const song: DeletedSong = {
        ...track,
        deletedAt: new Date().toISOString(),
        inTrash: uris[0] !== "",
        ...(uris[0] ? { trashUri: uris[0] } : {}),
    };
    saveLocal([song, ...localList().filter(other => other.id !== song.id)]);
    useDeletedSongs.setState({ songs: newestFirst(localList()) });
    await refreshLibrary();
    notify(`Deleted “${track.title}”`);
}

/** Moves a song to the server's trash for every device, or a folder song to Android's. */
export async function deleteSong(track: Track): Promise<void> {
    if (useDeletedSongs.getState().busy.has(track.id)) return;
    setBusy(track.id, true);
    try {
        if (!onServer()) {
            await deleteFromFolder(track);
            return;
        }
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

/** Takes a folder song back out of Android's trash (Android asks first). */
async function restoreToFolder(song: DeletedSong): Promise<void> {
    const restored = song.trashUri ? await Core.untrash([song.trashUri]).catch(() => false) : false;
    if (!restored) {
        // Refused, or Android emptied its trash: it can only be found again.
        saveLocal(localList().map(other => (other.id === song.id ? { ...other, inTrash: false } : other)));
        useDeletedSongs.setState({ songs: newestFirst(localList()) });
        return;
    }
    saveLocal(localList().filter(other => other.id !== song.id));
    useDeletedSongs.setState({ songs: newestFirst(localList()) });
    await refreshLibrary();
    notify(`Restored “${song.title}”`);
}

/** Puts a deleted song back from the server's trash, or Android's. */
export async function restoreSong(song: DeletedSong): Promise<void> {
    if (useDeletedSongs.getState().busy.has(song.id)) return;
    setBusy(song.id, true);
    try {
        if (!onServer()) {
            await restoreToFolder(song);
            return;
        }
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

/** Takes a song off the list for good (and out of the server's trash; Android empties its own). */
export async function forgetSong(song: DeletedSong): Promise<void> {
    if (useDeletedSongs.getState().busy.has(song.id)) return;
    if (!onServer()) {
        saveLocal(localList().filter(other => other.id !== song.id));
        useDeletedSongs.setState({ songs: newestFirst(localList()) });
        return;
    }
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

/**
 * A rescan found a deleted song back in the folder (put back from the
 * trash by another app, say): it's off the list, as on the desktop.
 */
export function dropReturnedSongs(presentIds: Set<string>): void {
    const list = localList();
    const kept = list.filter(song => !presentIds.has(song.id));
    if (kept.length === list.length) return;
    saveLocal(kept);
    if (!onServer()) useDeletedSongs.setState({ songs: newestFirst(kept) });
}

/** Clears the shown list (the server was joined or left); the next load picks the right one. */
export function forgetDeletedSongs(): void {
    useDeletedSongs.setState({ songs: [], loaded: false, busy: new Set() });
}
