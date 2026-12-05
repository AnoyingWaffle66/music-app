import { create } from "zustand";
import type { LikedTrack, Playlist } from "@music/shared-types";
import { ApiError } from "@music/api-client";
import {
    LocalJsonUserLibraryStore,
    PeerUserLibraryStore,
    ServerUserLibraryStore,
    likedAtForOrder,
    moveEntry,
    visibleToFullIndex,
    type UserLibraryFile,
} from "@music/sync";
import * as Core from "../../modules/music-core";
import { settings } from "../settings";
import { phonePeerLibrary } from "../peer/peer-session";
import { serverClient } from "../server/session";
import { notify } from "../ui/toast-store";

/**
 * Playlists and likes, as on the desktop:
 *
 * - without a server, the phone's own, in one JSON document
 *   (`<app files>/users/local/library.json`, written by music-core);
 * - with one, the server's (shared by every device). That works offline:
 *   changes are applied to a saved copy and queued (see @music/sync), then
 *   sent when the server is back;
 * - syncing with devices directly (peer mode), the change log the devices
 *   share (see peer/peer-session.ts).
 */

/** The phone's own playlists and likes belong to this user, as on the desktop. */
export const LOCAL_USER_ID = "local";

/** The phone's own document, through music-core. */
export const userLibraryFile: UserLibraryFile = {
    read: () => Core.call<string | null>("readUserLibrary"),
    write: async (_userId, contents) => {
        await Core.call("writeUserLibrary", { contents });
    },
};

/** This phone's own playlists and likes, whether or not it has a server. */
export function localUserStore(): LocalJsonUserLibraryStore {
    return new LocalJsonUserLibraryStore(LOCAL_USER_ID, userLibraryFile);
}

type LibraryStore = ServerUserLibraryStore | LocalJsonUserLibraryStore | PeerUserLibraryStore;

interface CollectionsState {
    status: "idle" | "loading" | "ready" | "error";
    playlists: Playlist[];
    /** Most recently liked first. */
    likedTracks: LikedTrack[];
    likedIds: Set<string>;
    /** Changes waiting for the server. */
    pending: number;
}

export const useCollections = create<CollectionsState>(() => ({
    status: "idle",
    playlists: [],
    likedTracks: [],
    likedIds: new Set(),
    pending: 0,
}));

const set = useCollections.setState;
const get = useCollections.getState;

let store: LibraryStore | null = null;

function userStore(): LibraryStore {
    const server = settings().server;
    if (!server && settings().peer) {
        if (!(store instanceof PeerUserLibraryStore)) store = new PeerUserLibraryStore(phonePeerLibrary);
        return store;
    }
    if (!server) {
        if (!(store instanceof LocalJsonUserLibraryStore)) store = localUserStore();
        return store;
    }
    if (!(store instanceof ServerUserLibraryStore) || store.userId !== server.serverId) {
        store = new ServerUserLibraryStore(server.serverId, serverClient);
    }
    return store;
}

/** The server's store, when there is one. */
export function serverStore(): ServerUserLibraryStore | null {
    const library = userStore();
    return library instanceof ServerUserLibraryStore ? library : null;
}

function setLikes(likes: LikedTrack[]): void {
    const likedTracks = [...likes].sort((a, b) => b.likedAt.localeCompare(a.likedAt));
    set({
        likedTracks,
        likedIds: new Set(likedTracks.map(like => like.trackId)),
    });
}

function updatePending(): void {
    set({ pending: serverStore()?.pending() ?? 0 });
}

function replacePlaylist(playlist: Playlist): void {
    set({
        playlists: get().playlists.map(p => (p.id === playlist.id ? playlist : p)),
    });
}

/** Writes in flight; a refresh then could undo them on screen. */
let writes = 0;

export async function loadCollections(): Promise<void> {
    const library = userStore();
    if (writes > 0) return;
    if (get().status === "idle") set({ status: "loading" });

    try {
        const [playlists, likes] = await Promise.all([library.listPlaylists(), library.listLikedTracks()]);
        if (writes > 0) return;
        set({ status: "ready", playlists });
        setLikes(likes);
    } catch (error) {
        console.warn(`Couldn't load playlists: ${error}`);
        if (get().status !== "ready") set({ status: "error" });
    }
    updatePending();
}

/** Sends offline changes, then reloads. Called whenever the connection comes up. */
export async function syncCollections(): Promise<void> {
    const library = serverStore();
    if (!library) return loadCollections();
    try {
        await library.flush();
    } catch (error) {
        console.warn(`Couldn't send offline changes: ${error}`);
    }
    await loadCollections();
}

async function run<T>(description: string, operation: (library: LibraryStore) => Promise<T>): Promise<T | null> {
    const library = userStore();
    writes++;
    try {
        return await operation(library);
    } catch (error) {
        console.warn(`Couldn't ${description}: ${error}`);
        notify(`Couldn't ${description}`);
        return null;
    } finally {
        writes--;
        updatePending();
        if (writes === 0 && get().status === "ready") void loadCollections();
    }
}

export async function createPlaylist(name: string): Promise<Playlist | null> {
    const playlist = await run("create the playlist", library => library.createPlaylist(name));
    if (playlist)
        set({
            playlists: [...get().playlists.filter(p => p.id !== playlist.id), playlist],
        });
    return playlist;
}

export async function renamePlaylist(playlistId: string, name: string): Promise<void> {
    const playlist = await run("rename the playlist", library => library.renamePlaylist(playlistId, name));
    if (playlist) replacePlaylist(playlist);
}

export async function deletePlaylist(playlistId: string): Promise<void> {
    const done = await run("delete the playlist", async library => {
        await library.deletePlaylist(playlistId);
        return true;
    });
    if (done) set({ playlists: get().playlists.filter(p => p.id !== playlistId) });
}

export async function addToPlaylist(playlistId: string, trackIds: string[]): Promise<void> {
    const playlist = await run("add to the playlist", library => library.addTracks(playlistId, trackIds));
    if (playlist) {
        replacePlaylist(playlist);
        notify(trackIds.length === 1 ? `Added to ${playlist.name}` : `Added ${trackIds.length} songs to ${playlist.name}`);
    }
}

/** Adds songs without a message (imports); returns the playlist. */
export async function appendToPlaylist(playlistId: string, trackIds: string[]): Promise<Playlist | null> {
    const playlist = await run("add to the playlist", library => library.addTracks(playlistId, trackIds));
    if (playlist) replacePlaylist(playlist);
    return playlist;
}

/** Likes songs with their own like times (imports); songs liked already stay as they are. */
export async function likeTracks(likes: LikedTrack[]): Promise<void> {
    const result = await run("like the songs", library => library.likeTracks(likes));
    if (result) setLikes(result);
}

export async function removeFromPlaylist(playlistId: string, entryId: string): Promise<void> {
    const playlist = await run("remove the song", library => library.removeEntry(playlistId, entryId));
    if (playlist) replacePlaylist(playlist);
}

export async function movePlaylistEntry(playlistId: string, entryId: string, toIndex: number): Promise<void> {
    // Shown at once; the store's answer follows.
    const current = get().playlists.find(p => p.id === playlistId);
    if (current)
        replacePlaylist({
            ...current,
            entries: moveEntry(current.entries, entryId, toIndex),
        });

    const playlist = await run("move the song", library => library.moveEntry(playlistId, entryId, toIndex));
    if (playlist) replacePlaylist(playlist);
}

export async function setLiked(trackId: string, liked: boolean): Promise<void> {
    // Shown at once; undone if the store refuses.
    const before = get().likedTracks;
    setLikes(liked ? [...before, { trackId, likedAt: new Date().toISOString() }] : before.filter(l => l.trackId !== trackId));

    const likes = await run(liked ? "like the song" : "unlike the song", library => library.setLiked(trackId, liked));
    setLikes(likes ?? before);
}

/**
 * Saves an edited playlist: `order` is the entry ids left, in their new
 * order, out of the `shown` ones (entries not shown, e.g. of deleted songs,
 * keep their places). Removals first, then one move per song out of place.
 */
export async function savePlaylistEdits(playlistId: string, shown: string[], order: string[]): Promise<void> {
    const current = get().playlists.find(p => p.id === playlistId);
    if (!current) return;
    const kept = new Set(order);
    const removed = shown.filter(id => !kept.has(id));

    // Shown at once: the edited list, as the moves below will make it.
    let entries = current.entries.filter(entry => !removed.includes(entry.entryId));
    const moves: { entryId: string; toIndex: number }[] = [];
    for (let i = 0; i < order.length; i++) {
        const visible = entries.filter(entry => kept.has(entry.entryId)).map(entry => entry.entryId);
        if (visible[i] === order[i]) continue;
        const toIndex = visibleToFullIndex(entries, visible, order[i], i);
        entries = moveEntry(entries, order[i], toIndex);
        moves.push({ entryId: order[i], toIndex });
    }
    replacePlaylist({ ...current, entries });

    const playlist = await run("save the playlist", async library => {
        let latest: Playlist | null = null;
        for (const entryId of removed) latest = await library.removeEntry(playlistId, entryId);
        for (const move of moves) latest = await library.moveEntry(playlistId, move.entryId, move.toIndex);
        return latest;
    });
    if (playlist) replacePlaylist(playlist);
}

/**
 * Saves edited Liked Songs: `order` is the songs left, newest first, out of
 * the `shown` ones (likes not shown, e.g. of deleted songs, stay as they
 * are). Removed songs are unliked; moved ones get new like times.
 */
export async function saveLikedEdits(shown: string[], order: string[]): Promise<void> {
    const before = get().likedTracks;
    const kept = new Set(order);
    const removed = shown.filter(id => !kept.has(id));
    const remaining = before.filter(like => !removed.includes(like.trackId));
    const changes = likedAtForOrder(
        remaining.filter(like => kept.has(like.trackId)),
        order,
    );
    const changed = new Map(changes.map(change => [change.trackId, change.likedAt]));
    setLikes(remaining.map(like => ({ ...like, likedAt: changed.get(like.trackId) ?? like.likedAt })));

    const library = userStore();
    writes++;
    try {
        for (const trackId of removed) await library.setLiked(trackId, false);
        for (const change of changes) await library.setLikedAt(change.trackId, change.likedAt);
    } catch (error) {
        console.warn(`Couldn't save Liked Songs: ${error}`);
        notify(
            error instanceof ApiError && error.kind === "notFound"
                ? "Update the server from the desktop app to reorder Liked Songs"
                : "Couldn't save Liked Songs",
        );
    } finally {
        writes--;
        updatePending();
        if (writes === 0) void loadCollections();
    }
}

/** Points playlists and likes at a song's new id (its audio was replaced). */
export async function replaceTrackId(oldId: string, newId: string): Promise<void> {
    await run("update playlists", library => library.replaceTrackId(oldId, newId));
}

/** Drops the current store (the server was joined or left) and loads the next. */
export function switchCollections(): void {
    forgetCollections();
    void loadCollections();
}

export function forgetCollections(): void {
    store = null;
    set({
        status: "idle",
        playlists: [],
        likedTracks: [],
        likedIds: new Set(),
        pending: 0,
    });
}
