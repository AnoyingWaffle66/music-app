import { create } from "zustand";
import type { ServerDeletedSong } from "@music/api-client";
import type { Track } from "@music/shared-types";
import type { PeerCommand } from "@music/sync";
import { desktopPeerLibrary } from "../peer/peer-library";
import { serverClient } from "../server/server-session";
import { loadSettings } from "../settings";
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

/**
 * Where the list lives: this device, the server (server mode), or the
 * change log shared with the person's other devices (peer mode).
 */
export type DeletedSongsSource = "local" | "server" | "peer";

interface DeletedSongsState {
    /** Newest first. */
    songs: DeletedSong[];
    byId: Map<string, DeletedSong>;
    source: DeletedSongsSource;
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

/** The new list; saved on this device unless it lives elsewhere. */
function withSongs(songs: DeletedSong[], source: DeletedSongsSource) {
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

            if (state.source === "peer") {
                const handled = peerHandledIds();
                handled.add(song.id);
                savePeerHandledIds(handled);
                const { deletedAt: _, ...listed } = song;
                runPeer({ type: "deleteSongs", tracks: [listed] });
            }

            return withSongs([song, ...state.songs.filter(s => s.id !== track.id)], state.source);
        }),

    remove: ids => {
        const removed = new Set(ids);
        const { songs: before, source } = get();
        const songs = before.filter(song => !removed.has(song.id));

        if (songs.length === before.length) return;

        set(withSongs(songs, source));

        if (source === "peer") runPeer({ type: "restoreSongs", trackIds: ids });

        if (source === "server") {
            void serverClient()
                .then(client => Promise.all(ids.map(id => client.forgetDeletedSong(id))))
                .catch(error => console.error(`Couldn't forget deleted songs on the server: ${error}`));
        }
    },
}));

/** Peer mode: songs this device has dealt with (trashed its copy of, or never had). */
const PEER_HANDLED_KEY = "music-peer-deleted-handled";

export function peerHandledIds(): Set<string> {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(PEER_HANDLED_KEY) ?? "[]");
        return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
    } catch {
        return new Set();
    }
}

export function savePeerHandledIds(ids: Set<string>): void {
    try {
        localStorage.setItem(PEER_HANDLED_KEY, JSON.stringify([...ids]));
    } catch {
        // Unavailable: the worst case is a second, harmless look.
    }
}

/** Sends a change to the other devices' shared list. */
function runPeer(command: PeerCommand): void {
    void desktopPeerLibrary
        .run(command)
        .catch(error => console.error(`Couldn't update the deleted songs shared with other devices: ${error}`));
}

function sourceFor(librarySource: "local" | "server"): DeletedSongsSource {
    if (librarySource === "server") return "server";
    return loadSettings().peer ? "peer" : "local";
}

/** Loads the list for the library's source: the server's, the shared one, or this device's. */
async function loadFor(source: DeletedSongsSource): Promise<void> {
    if (source === "local") {
        useDeletedSongsStore.setState({ source, ...indexed(load()) });
        return;
    }

    if (source === "peer") {
        if (useDeletedSongsStore.getState().source !== "peer") {
            useDeletedSongsStore.setState({ source, ...indexed([]) });
        }
        try {
            const songs = (await desktopPeerLibrary.document()).deletedSongs.filter(isDeletedSong);
            if (useDeletedSongsStore.getState().source === "peer") useDeletedSongsStore.setState(indexed(songs));
        } catch (error) {
            console.error(`Couldn't load the deleted songs shared with other devices: ${error}`);
        }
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

/** Reloads the server's or the shared list (changes made on other devices). */
export function refreshDeletedSongs(): Promise<void> {
    const { source } = useDeletedSongsStore.getState();
    return source === "local" ? Promise.resolve() : loadFor(source);
}

/** Loads the list peer mode (turned on or off) says to use. */
export function switchDeletedSongsToCurrentMode(): Promise<void> {
    return loadFor(sourceFor(useLibraryStore.getState().source));
}

useLibraryStore.subscribe((state, previous) => {
    if (state.source !== previous.source || (state.status === "ready" && previous.status !== "ready")) {
        const source = sourceFor(state.source);
        if (source !== useDeletedSongsStore.getState().source || source !== "local") {
            void loadFor(source);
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

    const { songs, source } = useDeletedSongsStore.getState();
    // In peer mode a song deleted on another device is still here until
    // this device trashes its copy: only songs dealt with here count.
    const handled = source === "peer" ? peerHandledIds() : null;
    const back = songs.filter(song => state.byId.has(song.id) && (!handled || handled.has(song.id)));

    if (back.length > 0) useDeletedSongsStore.getState().remove(back.map(song => song.id));
});
