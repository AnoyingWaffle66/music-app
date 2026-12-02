import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { OnlineTrack, Track } from "@music/shared-types";
import type { ContextMenuItem } from "./components/context-menu/ContextMenu";
import { findMatchInLibrary } from "./online/library-match";
import { describeOnlineError } from "./online/online-api";
import { onDownloadDone, useDownloadStore, type DownloadJob } from "./online/download-store";
import { useSearchStore } from "./pages/songs/search-store";
import { replaceTrackId } from "./stores/collections-store";
import { describeServerError, serverClient } from "./server/server-session";
import { useDeletedSongsStore, type DeletedSong } from "./stores/deleted-songs-store";
import { serverTrackUri, useLibraryStore } from "./stores/library-store";
import { navigate, notify } from "./stores/ui-store";

interface RestoreState {
    /**
     * Deleted songs being downloaded again: deleted id → the online
     * recording's id, or null while it's still being looked up.
     */
    restoring: Record<string, string | null>;
}

export const useRestoreStore = create<RestoreState>(() => ({ restoring: {} }));

function setRestoring(id: string, recordingId: string | null | undefined) {
    useRestoreStore.setState(state => {
        const restoring = { ...state.restoring };

        if (recordingId === undefined) delete restoring[id];
        else restoring[id] = recordingId;

        return { restoring };
    });
}

export type RestoreStatus =
    | { kind: "idle" }
    | { kind: "matching" }
    | { kind: "active"; job: DownloadJob };

/** Where downloading a deleted song again is at, for its row. */
export function useRestoreStatus(id: string): RestoreStatus {
    const recordingId = useRestoreStore(state => state.restoring[id]);
    const job = useDownloadStore(state => (recordingId ? state.jobs[recordingId] : undefined));

    if (recordingId === null) return { kind: "matching" };
    if (job) return { kind: "active", job };
    return { kind: "idle" };
}

function isBusy(id: string): boolean {
    const recordingId = useRestoreStore.getState().restoring[id];

    if (recordingId === null) return true;
    if (recordingId === undefined) return false;

    const job = useDownloadStore.getState().jobs[recordingId];
    return job !== undefined && job.state !== "failed" && job.state !== "needsChoice";
}

/** Lets the user pick the song from online results themselves. */
function searchOnline(song: DeletedSong) {
    const search = useSearchStore.getState();

    search.setQuery([song.artist, song.title].filter(Boolean).join(" "));
    search.setView("online");
    navigate({ name: "songs" });
}

/**
 * Downloads a deleted song again. Once it's in the library, its playlist
 * entries and like point at it again, in the places they were.
 */
export async function restoreDeletedSong(song: DeletedSong): Promise<void> {
    if (isBusy(song.id)) return;

    if (!useLibraryStore.getState().musicFolder) {
        notify("Choose a music folder first");
        return;
    }

    setRestoring(song.id, null);

    let match: OnlineTrack | null;

    try {
        match = await invoke<OnlineTrack | null>("online_match", {
            title: song.title,
            artist: song.artist ?? "",
            isrc: song.isrc ?? null,
            lengthMs: song.duration ? Math.round(song.duration * 1000) : null,
        });
    } catch (error) {
        setRestoring(song.id, undefined);
        notify(`Couldn't look up “${song.title}”: ${describeOnlineError(error)}`);
        return;
    }

    if (!match) {
        setRestoring(song.id, undefined);
        notify(`No exact match for “${song.title}”. Pick it from the online results.`);
        searchOnline(song);
        return;
    }

    setRestoring(song.id, match.recordingId);
    await useDownloadStore.getState().start(match);
}

/** Puts a song deleted on the server back from the server's trash. */
async function restoreFromServerTrash(song: DeletedSong): Promise<void> {
    if (isBusy(song.id)) return;
    setRestoring(song.id, null);

    try {
        const track = await (await serverClient()).restoreDeletedSong(song.id);

        // Same audio, same id: playlists and likes already point at it.
        useLibraryStore.getState().addTracks([{ ...track, uri: serverTrackUri(track.id, track.uri) }]);
        useDeletedSongsStore.setState(state => {
            const songs = state.songs.filter(s => s.id !== song.id);
            return { songs, byId: new Map(songs.map(s => [s.id, s])) };
        });
        notify(`Restored “${song.title}”`);
    } catch (error) {
        notify(`Couldn't restore “${song.title}”: ${describeServerError(error)}`);
    } finally {
        setRestoring(song.id, undefined);
    }
}

/**
 * "Restore" for a song still in the server's trash, else "Download again".
 * Downloading to the server isn't available yet, so that one says why.
 */
export function restoreMenuItem(song: DeletedSong): ContextMenuItem {
    if (song.inTrash) {
        return {
            label: "Restore from the server's trash",
            onSelect: () => void restoreFromServerTrash(song),
            disabled: isBusy(song.id),
        };
    }

    return {
        label: "Download again",
        onSelect: () => void restoreDeletedSong(song),
        disabled: isBusy(song.id),
    };
}

/** "Search online…": pick the version to download by hand. */
export function searchOnlineMenuItem(song: DeletedSong): ContextMenuItem {
    return { label: "Search online…", onSelect: () => searchOnline(song) };
}

/** Which deleted song a finished download brings back, if any. */
function deletedSongFor(recordingId: string, track: Track): string | null {
    const { restoring } = useRestoreStore.getState();
    const requested = Object.keys(restoring).find(id => restoring[id] === recordingId);

    if (requested) return requested;

    // Downloaded some other way (e.g. picked from the online results).
    const match = findMatchInLibrary(
        {
            recordingId: track.musicbrainzRecordingId ?? null,
            isrc: track.isrc ?? null,
            title: track.title,
            artist: track.artist ?? "",
            lengthMs: track.duration ? track.duration * 1000 : null,
        },
        useDeletedSongsStore.getState().songs
    );

    return match?.id ?? null;
}

/** Puts deleted songs back in their places as they're downloaded again. Returns a cleanup. */
export function setUpDeletedSongs(): () => void {
    return onDownloadDone((recordingId, track) => {
        const deletedId = deletedSongFor(recordingId, track);

        if (!deletedId) return;

        setRestoring(deletedId, undefined);
        useDeletedSongsStore.getState().remove([deletedId]);
        void replaceTrackId(deletedId, track.id);
    });
}

/** Forgets a deleted song for good (it stays in playlists as unavailable). */
export function forgetMenuItem(song: DeletedSong): ContextMenuItem {
    return {
        label: "Remove from Deleted songs",
        onSelect: () => useDeletedSongsStore.getState().remove([song.id]),
    };
}
