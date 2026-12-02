import { create } from "zustand";
import type { Track } from "@music/shared-types";
import { useLibraryStore } from "./library-store";

/**
 * A song the user deleted from the library. Kept so playlists, Liked and the
 * Songs page can still show it (in a "Deleted songs" section) and offer to
 * download it again. Playlist entries and likes keep pointing at `id`, which
 * holds the song's place for when it comes back.
 */
export interface DeletedSong extends Track {
    /** ISO date. */
    deletedAt: string;
}

const STORAGE_KEY = "music-deleted-songs";

interface DeletedSongsState {
    /** Newest first. */
    songs: DeletedSong[];
    byId: Map<string, DeletedSong>;
    add: (track: Track) => void;
    /** Forgets deleted songs (restored, or dismissed by the user). */
    remove: (ids: string[]) => void;
}

function isDeletedSong(value: unknown): value is DeletedSong {
    if (value === null || typeof value !== "object") return false;

    const song = value as Record<string, unknown>;

    return (
        typeof song.id === "string" &&
        typeof song.title === "string" &&
        typeof song.uri === "string" &&
        typeof song.sourceId === "string" &&
        typeof song.deletedAt === "string"
    );
}

function load(): DeletedSong[] {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : [];

        return Array.isArray(parsed) ? parsed.filter(isDeletedSong) : [];
    } catch {
        return [];
    }
}

function save(songs: DeletedSong[]): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(songs));
    } catch {
        // Storage quota exceeded or otherwise unavailable → ignore.
    }
}

function withSongs(songs: DeletedSong[]) {
    save(songs);
    return { songs, byId: new Map(songs.map(song => [song.id, song])) };
}

const initial = load();

export const useDeletedSongsStore = create<DeletedSongsState>(set => ({
    songs: initial,
    byId: new Map(initial.map(song => [song.id, song])),

    add: track =>
        set(state => {
            // Only the Track fields; a library track may carry extras.
            const song: DeletedSong = {
                id: track.id,
                title: track.title,
                artist: track.artist,
                album: track.album,
                genre: track.genre,
                year: track.year,
                trackNumber: track.trackNumber,
                discNumber: track.discNumber,
                duration: track.duration,
                isrc: track.isrc,
                musicbrainzRecordingId: track.musicbrainzRecordingId,
                sourceId: track.sourceId,
                uri: track.uri,
                deletedAt: new Date().toISOString(),
            };

            return withSongs([song, ...state.songs.filter(s => s.id !== track.id)]);
        }),

    remove: ids =>
        set(state => {
            const removed = new Set(ids);
            const songs = state.songs.filter(song => !removed.has(song.id));

            return songs.length === state.songs.length ? state : withSongs(songs);
        }),
}));

/**
 * A deleted song that shows up in the library again (put back from the
 * Recycle Bin and rescanned, or downloaded to the same path) is no longer
 * deleted.
 */
useLibraryStore.subscribe((state, previous) => {
    if (state.byId === previous.byId) return;

    const back = useDeletedSongsStore.getState().songs.filter(song => state.byId.has(song.id));

    if (back.length > 0) useDeletedSongsStore.getState().remove(back.map(song => song.id));
});
