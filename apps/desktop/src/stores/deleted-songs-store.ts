import { create } from "zustand";
import type { ServerDeletedSong } from "@music/api-client";
import type { Track } from "@music/shared-types";
import { serverClient } from "../server/server-session";
import { serverTrackUri, useLibraryStore } from "./library-store";

/**
 * A song the user deleted from the library. Kept so playlists, Liked and the
 * Songs page can still show it (in a "Deleted songs" section) and offer to
 * download it again. Playlist entries and likes keep pointing at `id`, which
 * holds the song's place for when it comes back.
 */
export interface DeletedSong extends Track {
    /** ISO date. */
    deletedAt: string;
    /** Server songs only: the file is still in the server's trash. */
    inTrash?: boolean;
}

/** A song from the server's deleted list, with the uri server songs play by. */
export function fromServerDeletedSong(song: ServerDeletedSong): DeletedSong {
    return { ...song, uri: serverTrackUri(song.id, song.uri) };
}

const STORAGE_KEY = "music-deleted-songs";

interface DeletedSongsState {
    /** Newest first. */
    songs: DeletedSong[];
    byId: Map<string, DeletedSong>;
    /** Where the list lives: this device, or the server (server mode). */
    source: "local" | "server";
    add: (track: Track) => void;
    /** Adds a song the server just deleted (it's on the server's list already). */
    addFromServer: (song: DeletedSong) => void;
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

function indexed(songs: DeletedSong[]) {
    return { songs, byId: new Map(songs.map(song => [song.id, song])) };
}

/** The new list; saved on this device unless it's the server's. */
function withSongs(songs: DeletedSong[], source: "local" | "server") {
    if (source === "local") save(songs);
    return indexed(songs);
}

const initial = load();

export const useDeletedSongsStore = create<DeletedSongsState>((set, get) => ({
    songs: initial,
    byId: new Map(initial.map(song => [song.id, song])),
    source: "local",

    addFromServer: song =>
        set(state => indexed([song, ...state.songs.filter(s => s.id !== song.id)])),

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

            return withSongs([song, ...state.songs.filter(s => s.id !== track.id)], state.source);
        }),

    remove: ids => {
        const removed = new Set(ids);
        const { songs: before, source } = get();
        const songs = before.filter(song => !removed.has(song.id));

        if (songs.length === before.length) return;

        set(withSongs(songs, source));

        if (source === "server") {
            void serverClient()
                .then(client => Promise.all(ids.map(id => client.forgetDeletedSong(id))))
                .catch(error => console.error(`Couldn't forget deleted songs on the server: ${error}`));
        }
    },
}));

/** Loads the list for the library's source: the server's, or this device's. */
async function loadFor(source: "local" | "server"): Promise<void> {
    if (source === "local") {
        useDeletedSongsStore.setState({ source, ...indexed(load()) });
        return;
    }

    // Switching from this device's list: don't show it as the server's.
    if (useDeletedSongsStore.getState().source !== "server") {
        useDeletedSongsStore.setState({ source, ...indexed([]) });
    }

    try {
        const songs = (await (await serverClient()).deletedSongs()).map(fromServerDeletedSong);

        if (useDeletedSongsStore.getState().source === "server") {
            useDeletedSongsStore.setState(indexed(songs));
        }
    } catch (error) {
        console.error(`Couldn't load the server's deleted songs: ${error}`);
    }
}

/** Reloads the server's list (changes made on other devices). */
export function refreshDeletedSongs(): Promise<void> {
    const { source } = useDeletedSongsStore.getState();
    return source === "server" ? loadFor("server") : Promise.resolve();
}

useLibraryStore.subscribe((state, previous) => {
    if (state.source !== previous.source || (state.status === "ready" && previous.status !== "ready")) {
        if (state.source !== useDeletedSongsStore.getState().source || state.source === "server") {
            void loadFor(state.source);
        }
    }
});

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
