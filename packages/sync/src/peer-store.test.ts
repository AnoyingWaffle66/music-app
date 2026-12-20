import { describe, expect, it, vi } from "vitest";
import { PeerUserLibraryStore, type PeerLibrary, type PeerLibraryDocument } from "./peer-store";

function library() {
    const document: PeerLibraryDocument = {
        playlists: [{ id: "p", ownerId: "local", name: "P", createdAt: "", updatedAt: "", entries: [] }],
        likedTracks: [{ trackId: "a", likedAt: "x" }],
        deletedSongs: [{ id: "d", title: "D", sourceId: "local", uri: "/d", deletedAt: "y" }],
    };
    const lib = { run: vi.fn(async (_command: unknown) => "result"), document: vi.fn(async () => document) };
    return { lib: lib as unknown as PeerLibrary & typeof lib, document };
}

describe("PeerUserLibraryStore", () => {
    it("reads lists from the log's document", async () => {
        const { lib, document } = library();
        const store = new PeerUserLibraryStore(lib);
        expect(store.userId).toBe("local");
        expect(await store.listPlaylists()).toBe(document.playlists);
        expect(await store.listLikedTracks()).toBe(document.likedTracks);
        expect(await store.deletedSongs()).toBe(document.deletedSongs);
    });

    it("turns each change into one command", async () => {
        const { lib } = library();
        const store = new PeerUserLibraryStore(lib);
        const track = { id: "t", title: "T", sourceId: "local", uri: "/t" };
        const likes = [{ trackId: "a", likedAt: "x" }];
        await store.createPlaylist("Mix");
        await store.createPlaylist("Mix", "d");
        await store.renamePlaylist("p", "N");
        await expect(store.deletePlaylist("p")).resolves.toBeUndefined();
        await store.addTracks("p", ["a"]);
        await store.removeEntry("p", "e");
        await store.moveEntry("p", "e", 1);
        await store.setLiked("a", false);
        await store.setLikedAt("a", "t");
        await store.likeTracks(likes);
        await expect(store.replaceTrackId("a", "b")).resolves.toBe("result");
        await store.deleteSongs([track]);
        await store.restoreSongs(["t"]);
        expect(lib.run.mock.calls.map(([command]) => command)).toEqual([
            { type: "createPlaylist", name: "Mix" },
            { type: "createPlaylist", name: "Mix", description: "d" },
            { type: "renamePlaylist", playlistId: "p", name: "N" },
            { type: "deletePlaylist", playlistId: "p" },
            { type: "addTracks", playlistId: "p", trackIds: ["a"] },
            { type: "removeEntry", playlistId: "p", entryId: "e" },
            { type: "moveEntry", playlistId: "p", entryId: "e", toIndex: 1 },
            { type: "setLiked", trackId: "a", liked: false },
            { type: "setLikedAt", trackId: "a", likedAt: "t" },
            { type: "likeTracks", likes },
            { type: "replaceTrackIds", changes: { a: "b" } },
            { type: "deleteSongs", tracks: [track] },
            { type: "restoreSongs", trackIds: ["t"] },
        ]);
    });
});
