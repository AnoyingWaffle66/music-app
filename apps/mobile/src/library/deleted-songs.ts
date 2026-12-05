import { create } from "zustand";
import type { ServerDeletedSong } from "@music/api-client";
import type { Track } from "@music/shared-types";
import type { PeerCommand } from "@music/sync";
import * as Core from "../../modules/music-core";
import { player } from "../playback/controller";
import { isPeerMode, phonePeerLibrary } from "../peer/peer-session";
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
 * - Synced with other devices (peer mode): the list is the one they share.
 *   A song deleted on one goes to each device's trash; where it sits in
 *   Android's trash stays on the phone (`music-peer-trash-uris`).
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

function peer(): boolean {
    return !onServer() && isPeerMode();
}

/* ---------- Peer mode ---------- */

const PEER_TRASH_KEY = "music-peer-trash-uris";
const PEER_HANDLED_KEY = "music-peer-deleted-handled";

/** Where this phone's copies of shared deleted songs sit in Android's trash. */
export function peerTrashUris(): Record<string, string> {
    return readJson<Record<string, string>>(PEER_TRASH_KEY, {});
}

function setTrashUri(id: string, uri: string | null): void {
    const uris = peerTrashUris();
    if (uri) uris[id] = uri;
    else delete uris[id];
    writeJson(PEER_TRASH_KEY, uris);
}

/** Songs this phone has dealt with (trashed its copy of, or never had). */
function handledIds(): Set<string> {
    return new Set(readJson<string[]>(PEER_HANDLED_KEY, []));
}

function saveHandled(ids: Iterable<string>): void {
    writeJson(PEER_HANDLED_KEY, [...ids]);
}

/** Peer mode turned on or off: start the shared bookkeeping afresh. */
export function resetPeerDeleted(): void {
    writeJson(PEER_HANDLED_KEY, []);
    writeJson(PEER_TRASH_KEY, {});
}

async function peerList(): Promise<DeletedSong[]> {
    const uris = peerTrashUris();
    const document = await phonePeerLibrary.document();
    return document.deletedSongs.map(song => {
        const trashUri = uris[song.id];
        return { ...(song as ServerDeletedSong), inTrash: !!trashUri, ...(trashUri ? { trashUri } : {}) };
    });
}

async function showPeerList(): Promise<void> {
    useDeletedSongs.setState({ songs: newestFirst(await peerList()), loaded: true });
}

function runPeer(command: PeerCommand): Promise<unknown> {
    return phonePeerLibrary.run(command);
}

/** Only the track's own fields, as the other devices should see it. */
function listed(track: Track): Track {
    const { trashUri: _uri, inTrash: _trash, deletedAt: _at, ...rest } = track as DeletedSong;
    return rest;
}

let trashing = false;
/** Songs the user kept when Android asked (this run of the app): not asked again. */
const declined = new Set<string>();

/**
 * Songs another device deleted: the copies in this phone's music folder go
 * to Android's trash (Android asks once, for all of them). Each song is
 * dealt with once, so one put back by hand stays.
 */
export async function trashSongsDeletedElsewhere(): Promise<void> {
    if (trashing || !peer()) return;
    trashing = true;
    try {
        const songs = await phonePeerLibrary.document().then(document => document.deletedSongs);
        const handled = handledIds();
        const here = songs.flatMap(song => {
            const path = handled.has(song.id) || declined.has(song.id) ? null : folderPath(song.id);
            return path ? [{ song, path }] : [];
        });

        if (here.length > 0) {
            const uris = await Core.trash(here.map(item => item.path)).catch(() => null);
            if (uris) {
                here.forEach((item, index) => {
                    player.removeTrack(item.song.id);
                    if (uris[index]) setTrashUri(item.song.id, uris[index]);
                });
                notify(here.length === 1 ? `“${here[0].song.title}” was deleted on another device` : `${here.length} songs deleted on other devices were moved to the trash`);
            } else {
                for (const item of here) declined.add(item.song.id);
            }
        }

        // Keep only ids still on the list (a restored song is fair game
        // again), less the ones kept here: they stay deleted elsewhere.
        saveHandled(songs.map(song => song.id).filter(id => !declined.has(id) || !folderPath(id)));
        if (here.length > 0) await refreshLibrary();
        await showPeerList();
    } catch (error) {
        console.warn(`Couldn't deal with songs deleted on other devices: ${error}`);
    } finally {
        trashing = false;
    }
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
    if (peer()) {
        await showPeerList().catch(() => {});
        return;
    }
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

    if (peer()) {
        saveHandled([...handledIds(), track.id]);
        if (uris[0]) setTrashUri(track.id, uris[0]);
        await runPeer({ type: "deleteSongs", tracks: [listed(track)] });
        await showPeerList();
        await refreshLibrary();
        notify(`Deleted “${track.title}”`);
        return;
    }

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
        if (peer() && !folderPath(track.id)) {
            // Another device's song: it goes from theirs (and into their trash).
            player.removeTrack(track.id);
            saveHandled([...handledIds(), track.id]);
            await runPeer({ type: "deleteSongs", tracks: [listed(track)] });
            await showPeerList();
            await refreshLibrary();
            notify(`Deleted “${track.title}”`);
            return;
        }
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
    if (peer()) {
        if (!restored) {
            setTrashUri(song.id, null);
            await showPeerList();
            return;
        }
        setTrashUri(song.id, null);
        await runPeer({ type: "restoreSongs", trackIds: [song.id] });
        await showPeerList();
        await refreshLibrary();
        notify(`Restored “${song.title}”`);
        return;
    }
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
    if (peer()) {
        setTrashUri(song.id, null);
        await runPeer({ type: "restoreSongs", trackIds: [song.id] }).catch(() => {});
        await showPeerList().catch(() => {});
        return;
    }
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
    if (peer()) {
        // Only songs this phone dealt with: one deleted elsewhere is still
        // here until it goes to the trash.
        const handled = handledIds();
        const back = useDeletedSongs
            .getState()
            .songs.filter(song => presentIds.has(song.id) && handled.has(song.id))
            .map(song => song.id);
        if (back.length > 0) {
            for (const id of back) setTrashUri(id, null);
            void runPeer({ type: "restoreSongs", trackIds: back })
                .then(() => showPeerList())
                .catch(() => {});
        }
        return;
    }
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
