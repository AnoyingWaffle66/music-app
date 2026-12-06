import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    createPlaylistWithPrompt,
    deletePlaylistWithConfirm,
    getLikedSongsMenuItems,
    getNewPlaylistMenuItems,
    getPlaylistMenuItems,
    playLikedSongs,
    playPlaylist,
    playTrackIds,
    renamePlaylistWithPrompt,
} from "./playlist-actions";
import { loadCollections, useCollectionsStore } from "./stores/collections-store";
import { useLibraryStore } from "./stores/library-store";
import { navigate, useNavigationStore } from "./stores/ui-store";
import { answer } from "./test/dialogs";
import { playlist, resetStore, track } from "./test/fixtures";
import { memoryUserLibraryStore } from "./test/memory-store";

const [a, b] = [track({ id: "a" }), track({ id: "b" })];

beforeEach(async () => {
    resetStore(useNavigationStore);
    resetStore(useLibraryStore);
    useLibraryStore.getState().addTracks([a, b]);
    await loadCollections(
        memoryUserLibraryStore({
            playlists: [playlist("p", ["a", "x", "b"], { name: "Mix" }), playlist("empty", [], { name: "Empty" })],
            likedTracks: [{ trackId: "b", likedAt: "2" }, { trackId: "a", likedAt: "1" }],
        }).store
    );
});

const names = () => useCollectionsStore.getState().playlists.map(p => p.name);

describe("prompts", () => {
    it("creates a playlist and opens it", async () => {
        const creating = createPlaylistWithPrompt();
        await answer("New");
        await creating;
        expect(names()).toContain("New");
        expect(useNavigationStore.getState().page).toMatchObject({ name: "playlist" });
    });

    it("does nothing when creating is cancelled", async () => {
        const creating = createPlaylistWithPrompt();
        await answer(null);
        await creating;
        expect(names()).toEqual(["Mix", "Empty"]);
    });

    it("renames only to a new name", async () => {
        const p = useCollectionsStore.getState().playlists[0];
        let renaming = renamePlaylistWithPrompt(p);
        expect((await answer("Mix")).type).toBe("prompt");
        await renaming;
        renaming = renamePlaylistWithPrompt(p);
        await answer("Better");
        await renaming;
        expect(names()[0]).toBe("Better");
    });

    it("deletes after asking, leaving its page and history", async () => {
        const p = useCollectionsStore.getState().playlists[0];
        navigate({ name: "playlist", playlistId: "p" });
        let deleting = deletePlaylistWithConfirm(p);
        await answer(false);
        expect(await deleting).toBe(false);
        deleting = deletePlaylistWithConfirm(p);
        await answer(true);
        expect(await deleting).toBe(true);
        expect(names()).toEqual(["Empty"]);
        expect(useNavigationStore.getState().page).toEqual({ name: "playlists" });
        expect(useNavigationStore.getState().back).not.toContainEqual({ name: "playlist", playlistId: "p" });
    });

    it("stays on another page after deleting", async () => {
        const p = useCollectionsStore.getState().playlists[1];
        navigate({ name: "liked" });
        const deleting = deletePlaylistWithConfirm(p);
        await answer(true);
        await deleting;
        expect(useNavigationStore.getState().page).toEqual({ name: "liked" });
    });
});

describe("playing", () => {
    it("plays the library's tracks, skipping missing ones", () => {
        const play = vi.fn();
        playTrackIds(play, ["x"], { kind: "search", name: "x" });
        expect(play).not.toHaveBeenCalled();
        playPlaylist(play, useCollectionsStore.getState().playlists[0]);
        expect(play).toHaveBeenCalledWith({ kind: "playlist", id: "p", name: "Mix" }, [a, b], 0);
        playLikedSongs(play);
        expect(play).toHaveBeenLastCalledWith({ kind: "liked", name: "Liked Songs" }, [b, a], 0);
    });
});

describe("menus", () => {
    it("builds the playlist menu", async () => {
        const play = vi.fn();
        const [p, empty] = useCollectionsStore.getState().playlists;
        const [playItem, rename, remove] = getPlaylistMenuItems(p, play);
        expect(getPlaylistMenuItems(empty, play)[0].disabled).toBe(true);
        playItem.onSelect();
        expect(play).toHaveBeenCalled();
        rename.onSelect();
        await answer(null);
        remove.onSelect();
        await answer(false);
    });

    it("builds the Liked Songs and new playlist menus", async () => {
        const play = vi.fn();
        const [likedPlay] = getLikedSongsMenuItems(play);
        expect(likedPlay.disabled).toBe(false);
        likedPlay.onSelect();
        expect(play).toHaveBeenCalled();
        useCollectionsStore.setState({ likedTracks: [], status: "loading" });
        expect(getLikedSongsMenuItems(play)[0].disabled).toBe(true);
        expect(getNewPlaylistMenuItems()[0].disabled).toBe(true);
        useCollectionsStore.setState({ status: "ready" });
        const [create] = getNewPlaylistMenuItems();
        create.onSelect();
        await answer(null);
    });
});
