import { create } from "zustand";
import type { LikedTrack, Playlist, UserLibraryStore } from "@music/shared-types";
import { ServerUserLibraryStore, likedAtForOrder, moveEntry } from "@music/sync";
import { createUserLibraryStore } from "../user-library/session";
import { confirmDialog, notify } from "./ui-store";

type LoadStatus = "loading" | "ready" | "error";

interface CollectionsState {
    status: LoadStatus;
    error: string | null;
    playlists: Playlist[];
    /** Most recently liked first. */
    likedTracks: LikedTrack[];
    /** For O(1) "is this liked?" checks in long lists. */
    likedIds: Set<string>;
}

/**
 * The current user's playlists and liked tracks. Components read from this
 * store; every change goes through the {@link UserLibraryStore} first, so
 * swapping in a server-backed store later needs no UI changes.
 */
export const useCollectionsStore = create<CollectionsState>(() => ({
    status: "loading",
    error: null,
    playlists: [],
    likedTracks: [],
    likedIds: new Set(),
}));

let store: UserLibraryStore = createUserLibraryStore();

/** The store in use now (the server's or this device's). */
export function currentUserLibraryStore(): UserLibraryStore {
    return store;
}

const set = useCollectionsStore.setState;
const get = useCollectionsStore.getState;

function sortLikes(likes: LikedTrack[]): LikedTrack[] {
    return [...likes].sort((a, b) => b.likedAt.localeCompare(a.likedAt));
}

function setLikes(likes: LikedTrack[]) {
    const likedTracks = sortLikes(likes);

    set({ likedTracks, likedIds: new Set(likedTracks.map(like => like.trackId)) });
}

function replacePlaylist(playlist: Playlist) {
    set({
        playlists: get().playlists.map(p => (p.id === playlist.id ? playlist : p)),
    });
}

/** Loads everything for `userStore` (defaults to the current user). */
export async function loadCollections(userStore: UserLibraryStore = store): Promise<void> {
    store = userStore;
    set({ status: "loading", error: null });

    try {
        const [playlists, likes] = await Promise.all([
            store.listPlaylists(),
            store.listLikedTracks(),
        ]);

        set({ status: "ready", playlists });
        setLikes(likes);
    } catch (error) {
        console.error(`Failed to load playlists: ${error}`);
        set({ status: "error", error: String(error) });
    }
}

/**
 * Switches to the store for the current library mode (this device's, or the
 * server's) and loads it. Call after the mode or pairing changes.
 */
export function switchCollectionsToCurrentMode(): Promise<void> {
    return loadCollections(createUserLibraryStore());
}

/**
 * Reloads from the store without showing a loading state, to pick up
 * changes made on other devices. Skipped while a like is being saved, so
 * an older answer can't undo it.
 */
export async function refreshCollectionsQuietly(): Promise<void> {
    if (get().status !== "ready" || pendingLikeWrites > 0) return;
    // A load from just before (the sync's own) would be reused otherwise.
    if (store instanceof ServerUserLibraryStore) store.invalidate();

    try {
        const [playlists, likes] = await Promise.all([store.listPlaylists(), store.listLikedTracks()]);

        if (pendingLikeWrites > 0) return;

        set({ playlists });
        setLikes(likes);
    } catch (error) {
        console.warn(`Couldn't refresh playlists: ${error}`);
    }
}

/**
 * Runs a store operation, reporting failures as a toast. After a failure the
 * state is reloaded from the store so the UI matches what was actually saved.
 */
async function run<T>(description: string, operation: () => Promise<T>): Promise<T | null> {
    try {
        return await operation();
    } catch (error) {
        console.error(`Failed to ${description}: ${error}`);
        notify(`Couldn't ${description}`);
        await loadCollections();
        return null;
    }
}

export async function createPlaylist(name: string): Promise<Playlist | null> {
    const playlist = await run("create playlist", () => store.createPlaylist(name));

    if (playlist) set({ playlists: [...get().playlists, playlist] });

    return playlist;
}

export async function renamePlaylist(playlistId: string, name: string): Promise<void> {
    const playlist = await run("rename playlist", () => store.renamePlaylist(playlistId, name));

    if (playlist) replacePlaylist(playlist);
}

export async function deletePlaylist(playlistId: string): Promise<boolean> {
    const deleted = await run("delete playlist", async () => {
        await store.deletePlaylist(playlistId);
        return true;
    });

    if (deleted) set({ playlists: get().playlists.filter(p => p.id !== playlistId) });

    return deleted ?? false;
}

export async function removeFromPlaylist(playlistId: string, entryId: string): Promise<void> {
    const playlist = await run("remove song", () => store.removeEntry(playlistId, entryId));

    if (playlist) replacePlaylist(playlist);
}

/**
 * Moves a playlist entry to `toIndex` (its position after the move). The new
 * order shows immediately; a failed save reloads the saved order.
 */
export async function movePlaylistEntry(
    playlistId: string,
    entryId: string,
    toIndex: number
): Promise<void> {
    const playlist = get().playlists.find(p => p.id === playlistId);

    if (!playlist) return;

    const entries = moveEntry(playlist.entries, entryId, toIndex);

    if (entries === playlist.entries) return;

    replacePlaylist({ ...playlist, entries });

    await run("reorder playlist", () => store.moveEntry(playlistId, entryId, toIndex));
}

/**
 * Adds tracks to a playlist. If any are already in it, asks before adding
 * duplicates. Resolves true if the tracks were added.
 */
export async function addToPlaylist(playlistId: string, trackIds: string[]): Promise<boolean> {
    const playlist = get().playlists.find(p => p.id === playlistId);

    if (!playlist || trackIds.length === 0) return false;

    const existing = new Set(playlist.entries.map(entry => entry.trackId));
    const duplicates = trackIds.filter(id => existing.has(id)).length;

    if (duplicates > 0) {
        const message =
            trackIds.length === 1
                ? `This song is already in "${playlist.name}".`
                : `${duplicates} of these songs are already in "${playlist.name}".`;

        const confirmed = await confirmDialog({
            title: "Already added",
            message: `${message} Add anyway?`,
            confirmLabel: "Add anyway",
        });

        if (!confirmed) return false;
    }

    const updated = await run("add to playlist", () => store.addTracks(playlistId, trackIds));

    if (!updated) return false;

    replacePlaylist(updated);
    notify(`Added to ${updated.name}`);

    return true;
}

let pendingLikeWrites = 0;

/** Likes or unlikes a track. The heart updates immediately. */
export async function setLiked(trackId: string, liked: boolean): Promise<void> {
    const { likedTracks } = get();

    // Optimistic update so the heart responds instantly.
    setLikes(
        liked
            ? [...likedTracks, { trackId, likedAt: new Date().toISOString() }]
            : likedTracks.filter(like => like.trackId !== trackId)
    );

    pendingLikeWrites++;

    const likes = await run(liked ? "like song" : "unlike song", () =>
        store.setLiked(trackId, liked)
    );

    pendingLikeWrites--;

    // With rapid clicks, an earlier result would briefly undo a later
    // optimistic update; only the last write's result is authoritative.
    if (likes && pendingLikeWrites === 0) setLikes(likes);
}

/**
 * Moves a liked song to `to` among `visibleIds` (the songs shown, newest
 * first; likes of deleted songs aren't shown and keep their times). Liked
 * Songs is ordered by when each song was liked, so the moved song gets a new
 * like time between its new neighbours'. The new order shows immediately.
 */
export async function moveLikedSong(visibleIds: string[], trackId: string, to: number): Promise<void> {
    const from = visibleIds.indexOf(trackId);
    const target = Math.min(Math.max(to, 0), visibleIds.length - 1);

    if (from < 0 || from === target) return;

    const order = [...visibleIds];
    order.splice(from, 1);
    order.splice(target, 0, trackId);

    const { likedTracks } = get();
    const shown = new Set(visibleIds);
    const changes = likedAtForOrder(likedTracks.filter(like => shown.has(like.trackId)), order);

    if (changes.length === 0) return;

    const changed = new Map(changes.map(change => [change.trackId, change.likedAt]));
    setLikes(likedTracks.map(like => ({ ...like, likedAt: changed.get(like.trackId) ?? like.likedAt })));

    pendingLikeWrites++;

    const likes = await run("reorder Liked Songs", async () => {
        let latest: LikedTrack[] = [];
        for (const change of changes) latest = await store.setLikedAt(change.trackId, change.likedAt);
        return latest;
    });

    pendingLikeWrites--;

    if (likes && pendingLikeWrites === 0) setLikes(likes);
}

/** Likes many tracks in one write (used by imports). */
export async function likeTracks(likes: LikedTrack[]): Promise<void> {
    if (likes.length === 0) return;

    const result = await run("like songs", () => store.likeTracks(likes));

    if (result && pendingLikeWrites === 0) setLikes(result);
}

/**
 * Appends tracks to a playlist without asking or notifying, skipping any
 * already in it (used by imports). Returns the updated playlist.
 */
export async function appendToPlaylist(playlistId: string, trackIds: string[]): Promise<Playlist | null> {
    const playlist = get().playlists.find(p => p.id === playlistId);

    if (!playlist) return null;

    const existing = new Set(playlist.entries.map(entry => entry.trackId));
    const added = [...new Set(trackIds)].filter(id => !existing.has(id));

    if (added.length === 0) return playlist;

    const updated = await run("add to playlist", () => store.addTracks(playlistId, added));

    if (updated) replacePlaylist(updated);

    return updated;
}

/**
 * Points playlist entries and likes for `oldId` at `newId`, keeping their
 * positions (a song's file moved, or a deleted song came back).
 */
export async function replaceTrackId(oldId: string, newId: string): Promise<void> {
    if (oldId === newId) return;

    await run("update playlists", () => replaceTrackIds(new Map([[oldId, newId]])));
}

/**
 * {@link replaceTrackId} for many tracks in one write. Resolves once the
 * change is saved; rejects if it couldn't be, so callers can retry.
 */
export async function replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<void> {
    if (changes.size === 0) return;

    const changed = await store.replaceTrackIds(changes);

    if (!changed) return;

    const [playlists, likes] = await Promise.all([store.listPlaylists(), store.listLikedTracks()]);

    set({ playlists });
    if (pendingLikeWrites === 0) setLikes(likes);
}

export function toggleLiked(trackId: string): Promise<void> {
    return setLiked(trackId, !get().likedIds.has(trackId));
}

export function useIsLiked(trackId: string | undefined): boolean {
    return useCollectionsStore(state => (trackId ? state.likedIds.has(trackId) : false));
}

export function usePlaylist(playlistId: string): Playlist | undefined {
    return useCollectionsStore(state => state.playlists.find(p => p.id === playlistId));
}
