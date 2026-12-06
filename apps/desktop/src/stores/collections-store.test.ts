import type { UserLibraryStore } from "@music/shared-types";
import { ServerUserLibraryStore } from "@music/sync";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryUserLibraryStore } from "../test/memory-store";
import { playlist } from "../test/fixtures";
import {
    addToPlaylist,
    appendToPlaylist,
    createPlaylist,
    currentUserLibraryStore,
    deletePlaylist,
    likeTracks,
    loadCollections,
    moveLikedSong,
    movePlaylistEntry,
    refreshCollectionsQuietly,
    removeFromPlaylist,
    renamePlaylist,
    replaceTrackId,
    replaceTrackIds,
    setLiked,
    switchCollectionsToCurrentMode,
    toggleLiked,
    useCollectionsStore,
    useIsLiked,
    usePlaylist,
} from "./collections-store";
import { useDialogStore, useToastStore } from "./ui-store";

let store: UserLibraryStore;

const state = () => useCollectionsStore.getState();
const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

async function useStore(initial?: object) {
    store = memoryUserLibraryStore(initial).store;
    await loadCollections(store);
}

/** Answers the open confirm dialog. */
function answer(confirmed: boolean) {
    const dialog = useDialogStore.getState().dialog;
    if (dialog?.type !== "confirm") throw new Error("no confirm dialog");
    dialog.resolve(confirmed);
}

beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await useStore({
        playlists: [playlist("p", ["a", "b"], { name: "Mix" })],
        likedTracks: [
            { trackId: "a", likedAt: t(10) },
            { trackId: "b", likedAt: t(30) },
            { trackId: "c", likedAt: t(20) },
        ],
    });
    return () => vi.restoreAllMocks();
});

describe("loading", () => {
    it("loads playlists and likes, newest like first", () => {
        expect(state().status).toBe("ready");
        expect(currentUserLibraryStore()).toBe(store);
        expect(state().playlists.map(p => p.id)).toEqual(["p"]);
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["b", "c", "a"]);
        expect(state().likedIds.has("a")).toBe(true);
    });

    it("reports a failed load", async () => {
        const failing = { listPlaylists: () => Promise.reject(new Error("corrupt")), listLikedTracks: async () => [] } as unknown as UserLibraryStore;
        await loadCollections(failing);
        expect(state()).toMatchObject({ status: "error", error: "Error: corrupt" });
    });

    it("switches to the store for the current mode", async () => {
        await switchCollectionsToCurrentMode();
        expect(currentUserLibraryStore()).not.toBe(store);
    });
});

describe("refreshCollectionsQuietly", () => {
    it("picks up changes made elsewhere", async () => {
        await store.createPlaylist("Elsewhere");
        await refreshCollectionsQuietly();
        expect(state().playlists.map(p => p.name)).toEqual(["Mix", "Elsewhere"]);
    });

    it("skips when not loaded", async () => {
        useCollectionsStore.setState({ status: "loading" });
        await store.createPlaylist("Elsewhere");
        await refreshCollectionsQuietly();
        expect(state().playlists).toHaveLength(1);
    });

    it("invalidates a server store's shared load first", async () => {
        const server = new ServerUserLibraryStore("s", async () => ({ collections: async () => ({ playlists: [], likes: [] }) }) as never);
        const invalidate = vi.spyOn(server, "invalidate");
        await loadCollections(server);
        await refreshCollectionsQuietly();
        expect(invalidate).toHaveBeenCalled();
    });

    it("logs a failed refresh and keeps what it has", async () => {
        vi.spyOn(store, "listPlaylists").mockRejectedValueOnce(new Error("x"));
        await refreshCollectionsQuietly();
        expect(state().playlists).toHaveLength(1);
        expect(console.warn).toHaveBeenCalled();
    });

    it("drops the answer if a like was saved meanwhile", async () => {
        let release!: () => void;
        vi.spyOn(store, "listPlaylists").mockImplementationOnce(() => new Promise(r => (release = () => r([])))).mockImplementation(async () => []);
        const refreshing = refreshCollectionsQuietly();
        const liking = setLiked("z", true);
        release();
        await refreshing;
        expect(state().playlists).toHaveLength(1);
        await liking;
    });

    it("skips while a like is being saved", async () => {
        let release!: () => void;
        vi.spyOn(store, "setLiked").mockImplementationOnce(() => new Promise(r => (release = () => r([]))));
        const liking = setLiked("z", true);
        const list = vi.spyOn(store, "listPlaylists");
        await refreshCollectionsQuietly();
        expect(list).not.toHaveBeenCalled();
        release();
        await liking;
    });
});

describe("playlists", () => {
    it("creates, renames, removes entries and deletes", async () => {
        const created = await createPlaylist("New");
        expect(created?.name).toBe("New");
        await renamePlaylist(created!.id, "Renamed");
        expect(state().playlists.map(p => p.name)).toEqual(["Mix", "Renamed"]);
        await removeFromPlaylist("p", "p-e0");
        expect(state().playlists[0].entries.map(e => e.trackId)).toEqual(["b"]);
        expect(await deletePlaylist(created!.id)).toBe(true);
        expect(state().playlists.map(p => p.id)).toEqual(["p"]);
    });

    it("reports a failure with a toast and reloads", async () => {
        expect(await deletePlaylist("missing")).toBe(true); // deleting nothing is fine
        await renamePlaylist("missing", "x");
        expect(useToastStore.getState().toasts[0].message).toBe("Couldn't rename playlist");
        vi.spyOn(store, "createPlaylist").mockRejectedValueOnce(new Error("disk"));
        expect(await createPlaylist("x")).toBeNull();
        vi.spyOn(store, "deletePlaylist").mockRejectedValueOnce(new Error("disk"));
        expect(await deletePlaylist("p")).toBe(false);
        await removeFromPlaylist("missing", "e");
        expect(state().playlists).toHaveLength(1);
    });

    it("moves an entry right away and saves it", async () => {
        await movePlaylistEntry("p", "p-e1", 0);
        expect(state().playlists[0].entries.map(e => e.trackId)).toEqual(["b", "a"]);
        expect((await store.listPlaylists())[0].entries.map(e => e.trackId)).toEqual(["b", "a"]);
    });

    it("ignores moves to the same place or in an unknown playlist", async () => {
        const move = vi.spyOn(store, "moveEntry");
        await movePlaylistEntry("p", "p-e0", 0);
        await movePlaylistEntry("missing", "e", 0);
        expect(move).not.toHaveBeenCalled();
    });

    it("adds songs, asking before adding duplicates", async () => {
        expect(await addToPlaylist("missing", ["x"])).toBe(false);
        expect(await addToPlaylist("p", [])).toBe(false);
        expect(await addToPlaylist("p", ["c"])).toBe(true);
        expect(useToastStore.getState().toasts[0].message).toBe("Added to Mix");

        const one = addToPlaylist("p", ["a"]);
        expect((useDialogStore.getState().dialog as { message: string }).message).toContain("This song is already");
        answer(false);
        expect(await one).toBe(false);

        const many = addToPlaylist("p", ["a", "b", "d"]);
        expect((useDialogStore.getState().dialog as { message: string }).message).toContain("2 of these songs");
        answer(true);
        expect(await many).toBe(true);
        expect(state().playlists[0].entries.map(e => e.trackId)).toEqual(["a", "b", "c", "a", "b", "d"]);
    });

    it("reports a failed add", async () => {
        vi.spyOn(store, "addTracks").mockRejectedValueOnce(new Error("x"));
        expect(await addToPlaylist("p", ["z"])).toBe(false);
    });

    it("appends without duplicates or questions", async () => {
        expect(await appendToPlaylist("missing", ["x"])).toBeNull();
        const unchanged = await appendToPlaylist("p", ["a", "b"]);
        expect(unchanged?.entries).toHaveLength(2);
        const updated = await appendToPlaylist("p", ["c", "c", "a"]);
        expect(updated?.entries.map(e => e.trackId)).toEqual(["a", "b", "c"]);
        vi.spyOn(store, "addTracks").mockRejectedValueOnce(new Error("x"));
        expect(await appendToPlaylist("p", ["q"])).toBeNull();
    });
});

describe("likes", () => {
    it("likes and unlikes right away", async () => {
        const liking = setLiked("d", true);
        expect(state().likedIds.has("d")).toBe(true);
        await liking;
        await toggleLiked("d");
        expect(state().likedIds.has("d")).toBe(false);
        expect((await store.listLikedTracks()).some(l => l.trackId === "d")).toBe(false);
    });

    it("keeps the latest optimistic state during rapid clicks", async () => {
        const first = setLiked("d", true);
        const second = setLiked("d", false);
        await Promise.all([first, second]);
        expect(state().likedIds.has("d")).toBe(false);
    });

    it("reverts to the saved likes after a failure", async () => {
        vi.spyOn(store, "setLiked").mockRejectedValueOnce(new Error("x"));
        await setLiked("d", true);
        expect(state().likedIds.has("d")).toBe(false);
        expect(useToastStore.getState().toasts[0].message).toBe("Couldn't like song");
    });

    it("moves a liked song by giving it a new like time", async () => {
        // Shown: b (30), c (20), a (10). Move a to the top.
        await moveLikedSong(["b", "c", "a"], "a", 0);
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["a", "b", "c"]);
        expect((await store.listLikedTracks()).find(l => l.trackId === "a")?.likedAt).toBe(t(31));
    });

    it("ignores moves that change nothing", async () => {
        const spy = vi.spyOn(store, "setLikedAt");
        await moveLikedSong(["b", "c", "a"], "zz", 0);
        await moveLikedSong(["b", "c", "a"], "b", -3);
        await moveLikedSong(["b", "c"], "c", 1);
        expect(spy).not.toHaveBeenCalled();
    });

    it("ignores a move whose order already matches the times", async () => {
        // visibleIds out of step with the likes: moving makes it match.
        const spy = vi.spyOn(store, "setLikedAt");
        await moveLikedSong(["c", "b", "a"], "c", 1);
        expect(spy).not.toHaveBeenCalled();
    });

    it("reverts a failed reorder", async () => {
        vi.spyOn(store, "setLikedAt").mockRejectedValueOnce(new Error("x"));
        await moveLikedSong(["b", "c", "a"], "a", 0);
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["b", "c", "a"]);
    });

    it("likes many at once", async () => {
        await likeTracks([]);
        await likeTracks([{ trackId: "n", likedAt: t(99) }]);
        expect(state().likedTracks[0].trackId).toBe("n");
    });
});

describe("replacing track ids", () => {
    it("points entries and likes at the new id", async () => {
        await replaceTrackId("a", "a");
        await replaceTrackId("a", "A");
        expect(state().playlists[0].entries.map(e => e.trackId)).toEqual(["A", "b"]);
        expect(state().likedIds.has("A")).toBe(true);
    });

    it("does nothing for no changes, and reloads nothing when nothing matched", async () => {
        const list = vi.spyOn(store, "listPlaylists");
        await replaceTrackIds(new Map());
        await replaceTrackIds(new Map([["zz", "yy"]]));
        expect(list).not.toHaveBeenCalled();
    });

    it("rejects when the change couldn't be saved", async () => {
        vi.spyOn(store, "replaceTrackIds").mockRejectedValueOnce(new Error("disk"));
        await expect(replaceTrackIds(new Map([["a", "b"]]))).rejects.toThrow("disk");
        vi.spyOn(store, "replaceTrackIds").mockRejectedValueOnce(new Error("disk"));
        await replaceTrackId("a", "q"); // reported as a toast instead
        expect(useToastStore.getState().toasts[0].message).toBe("Couldn't update playlists");
    });
});

describe("hooks", () => {
    it("tells whether a song is liked and finds a playlist", async () => {
        const { result } = renderHook(() => [useIsLiked("a"), useIsLiked(undefined), usePlaylist("p")?.name] as const);
        expect(result.current).toEqual([true, false, "Mix"]);
        await act(() => setLiked("a", false));
        expect(result.current[0]).toBe(false);
    });
});
