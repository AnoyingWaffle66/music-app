import type { ApiClient } from "@music/api-client";
import type { UserLibraryStore } from "@music/shared-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserLibraryFile } from "./local-store";
import { copyCollectionsBack, copyCollectionsOnce, forgetCollectionsCopied } from "./local-copies";
import { collections, MemoryStorage, playlist, setupPlatform } from "./test/helpers";

let storage: MemoryStorage;
beforeEach(() => {
    storage = setupPlatform();
});

function localStore(playlists = 0, likes = 0) {
    return {
        listPlaylists: vi.fn(async () => Array.from({ length: playlists }, (_, i) => playlist(`p${i}`))),
        listLikedTracks: vi.fn(async () => Array.from({ length: likes }, (_, i) => ({ trackId: `t${i}`, likedAt: "x" }))),
    } as unknown as UserLibraryStore;
}

describe("copyCollectionsOnce", () => {
    it("sends playlists and likes in batches, once per server", async () => {
        const client = { importPlaylists: vi.fn(async (_batch: unknown[]) => ({})), importLikes: vi.fn(async (_batch: unknown[]) => []) };
        const sent = await copyCollectionsOnce("s", localStore(45, 5001), client as unknown as ApiClient);
        expect(sent).toBe(true);
        expect(client.importPlaylists.mock.calls.map(([batch]) => batch.length)).toEqual([20, 20, 5]);
        expect(client.importLikes.mock.calls.map(([batch]) => batch.length)).toEqual([5000, 1]);
        expect(storage.getItem("music-collections-copied-s")).toBeTruthy();

        expect(await copyCollectionsOnce("s", localStore(1), client as unknown as ApiClient)).toBe(false);
        expect(client.importPlaylists).toHaveBeenCalledTimes(3);

        forgetCollectionsCopied("s");
        expect(storage.getItem("music-collections-copied-s")).toBeNull();
    });

    it("reports false when there was nothing to send, but remembers it", async () => {
        const client = { importPlaylists: vi.fn(), importLikes: vi.fn() };
        expect(await copyCollectionsOnce("s", localStore(), client as unknown as ApiClient)).toBe(false);
        expect(client.importPlaylists).not.toHaveBeenCalled();
        expect(storage.getItem("music-collections-copied-s")).toBeTruthy();
    });
});

describe("copyCollectionsBack", () => {
    function file(initial: string | null) {
        const f = { contents: initial, read: vi.fn(async () => f.contents), write: vi.fn(async (_: string, c: string) => void (f.contents = c)) };
        return f;
    }

    it("merges the server's playlists and likes into the local document", async () => {
        const local = {
            version: 1,
            userId: "local",
            playlists: [playlist("shared", [], { name: "old" }), playlist("mine")],
            likedTracks: [{ trackId: "a", likedAt: "local" }],
        };
        const f = file(JSON.stringify(local));
        const client = {
            collections: async () => collections([playlist("shared", [], { name: "server" }), playlist("theirs")], [["a", "srv"], ["b", "srv"]]),
        };
        await copyCollectionsBack(client as unknown as ApiClient, f as unknown as UserLibraryFile, "local");
        const merged = JSON.parse(f.contents!);
        expect(merged.playlists.map((p: { id: string; name: string; ownerId: string }) => [p.id, p.name, p.ownerId])).toEqual([
            ["mine", "mine", "server"],
            ["shared", "server", "local"],
            ["theirs", "theirs", "local"],
        ]);
        expect(merged.likedTracks).toEqual([
            { trackId: "a", likedAt: "local" },
            { trackId: "b", likedAt: "srv" },
        ]);
    });

    it("starts from an empty document when there is none", async () => {
        const f = file(null);
        const client = { collections: async () => collections([playlist("p")], [["a", "x"]]) };
        await copyCollectionsBack(client as unknown as ApiClient, f as unknown as UserLibraryFile, "me");
        expect(JSON.parse(f.contents!)).toMatchObject({ version: 1, userId: "me", likedTracks: [{ trackId: "a" }] });
    });
});
