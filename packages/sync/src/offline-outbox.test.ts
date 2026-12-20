import { ApiError, type ApiClient } from "@music/api-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyOp, clearOutbox, flushOps, loadOutbox, prepareOp, saveOutbox, type OutboxOp } from "./offline-outbox";
import { collections, MemoryStorage, playlist, setupPlatform } from "./test/helpers";

let storage: MemoryStorage;

beforeEach(() => {
    storage = setupPlatform();
    vi.useFakeTimers({ now: new Date("2026-03-01T12:00:00.000Z") });
    return () => vi.useRealTimers();
});

const NOW = "2026-03-01T12:00:00.000Z";

describe("applyOp", () => {
    it("creates a playlist, with or without a description", () => {
        const withDescription = applyOp(collections(), { kind: "createPlaylist", id: "p", name: "Mix", description: "d" });
        expect(withDescription.playlists).toEqual([
            { id: "p", ownerId: "server", name: "Mix", description: "d", createdAt: NOW, updatedAt: NOW, entries: [] },
        ]);
        const plain = applyOp(collections(), { kind: "createPlaylist", id: "p", name: "Mix" });
        expect(plain.playlists[0]).not.toHaveProperty("description");
    });

    it("renames and deletes playlists", () => {
        const start = collections([playlist("p"), playlist("q")]);
        const renamed = applyOp(start, { kind: "renamePlaylist", playlistId: "p", name: "New" });
        expect(renamed.playlists[0]).toMatchObject({ name: "New", updatedAt: NOW });
        expect(renamed.playlists[1]).toBe(start.playlists[1]);
        expect(applyOp(start, { kind: "deletePlaylist", playlistId: "p" }).playlists.map(p => p.id)).toEqual(["q"]);
    });

    it("throws notFound for a missing playlist", () => {
        expect(() => applyOp(collections(), { kind: "renamePlaylist", playlistId: "x", name: "n" })).toThrow(ApiError);
    });

    it("adds, removes and moves entries", () => {
        let copy = collections([playlist("p", [["e1", "t1"]])]);
        copy = applyOp(copy, { kind: "addTracks", playlistId: "p", trackIds: ["t2", "t3"], entryIds: ["e2", "e3"] });
        expect(copy.playlists[0].entries.map(e => [e.entryId, e.trackId, e.addedAt])).toEqual([
            ["e1", "t1", "2026-01-01T00:00:00.000Z"],
            ["e2", "t2", NOW],
            ["e3", "t3", NOW],
        ]);
        copy = applyOp(copy, { kind: "moveEntry", playlistId: "p", entryId: "e3", toIndex: 0 });
        expect(copy.playlists[0].entries.map(e => e.entryId)).toEqual(["e3", "e1", "e2"]);
        copy = applyOp(copy, { kind: "removeEntry", playlistId: "p", entryId: "e1" });
        expect(copy.playlists[0].entries.map(e => e.entryId)).toEqual(["e3", "e2"]);
    });

    it("likes and unlikes, ignoring no-ops", () => {
        const start = collections([], [["a", "x"]]);
        expect(applyOp(start, { kind: "setLiked", trackId: "a", liked: true })).toBe(start);
        expect(applyOp(start, { kind: "setLiked", trackId: "b", liked: false })).toBe(start);
        expect(applyOp(start, { kind: "setLiked", trackId: "b", liked: true }).likes).toEqual([
            { trackId: "a", likedAt: "x" },
            { trackId: "b", likedAt: NOW },
        ]);
        expect(applyOp(start, { kind: "setLiked", trackId: "a", liked: false }).likes).toEqual([]);
    });

    it("changes when a song was liked", () => {
        const start = collections([], [["a", "x"], ["b", "y"]]);
        expect(applyOp(start, { kind: "setLikedAt", trackId: "b", likedAt: "z" }).likes).toEqual([
            { trackId: "a", likedAt: "x" },
            { trackId: "b", likedAt: "z" },
        ]);
    });

    it("likes many songs, skipping liked ones and duplicates", () => {
        const start = collections([], [["a", "x"]]);
        const result = applyOp(start, {
            kind: "likeTracks",
            likes: [
                { trackId: "a", likedAt: "new" },
                { trackId: "b", likedAt: "1" },
                { trackId: "b", likedAt: "2" },
            ],
        });
        expect(result.likes).toEqual([
            { trackId: "a", likedAt: "x" },
            { trackId: "b", likedAt: "1" },
        ]);
    });

    it("replaces track ids everywhere, merging likes", () => {
        const start = collections([playlist("p", [["e1", "old"], ["e2", "keep"]])], [["old", "1"], ["new", "2"], ["keep", "3"]]);
        const result = applyOp(start, { kind: "replaceTrackIds", changes: [["old", "new"]] });
        expect(result.playlists[0].entries.map(e => e.trackId)).toEqual(["new", "keep"]);
        expect(result.likes).toEqual([
            { trackId: "new", likedAt: "1" },
            { trackId: "keep", likedAt: "3" },
        ]);
    });
});

describe("prepareOp", () => {
    it("gives songs added offline temporary entry ids", () => {
        const op: OutboxOp = { kind: "addTracks", playlistId: "p", trackIds: ["a", "b"], entryIds: [] };
        expect(prepareOp(op)).toEqual({ ...op, entryIds: ["uuid-1", "uuid-2"] });
    });

    it("leaves complete ops alone", () => {
        const add: OutboxOp = { kind: "addTracks", playlistId: "p", trackIds: ["a"], entryIds: ["e"] };
        expect(prepareOp(add)).toBe(add);
        const like: OutboxOp = { kind: "setLiked", trackId: "a", liked: true };
        expect(prepareOp(like)).toBe(like);
    });
});

function fakeClient(overrides: Partial<Record<keyof ApiClient, unknown>> = {}) {
    const ok = () => vi.fn().mockResolvedValue(undefined);
    return {
        createPlaylist: ok(),
        renamePlaylist: ok(),
        deletePlaylist: ok(),
        addTracks: vi.fn().mockResolvedValue(playlist("p", [["s0", "x"], ["s1", "a"], ["s2", "b"]])),
        removeEntry: ok(),
        moveEntry: ok(),
        setLiked: ok(),
        importLikes: ok(),
        setLikedAt: ok(),
        replaceTrackIds: ok(),
        ...overrides,
    } as unknown as ApiClient & Record<string, ReturnType<typeof vi.fn>>;
}

describe("flushOps", () => {
    it("sends every kind of op in order, mapping temporary entry ids", async () => {
        const client = fakeClient();
        const likes = [{ trackId: "a", likedAt: "x" }];
        const ops: OutboxOp[] = [
            { kind: "createPlaylist", id: "p", name: "Mix", description: "d" },
            { kind: "renamePlaylist", playlistId: "p", name: "New" },
            { kind: "addTracks", playlistId: "p", trackIds: ["a", "b"], entryIds: ["tmp1", "tmp2"] },
            { kind: "moveEntry", playlistId: "p", entryId: "tmp2", toIndex: 0 },
            { kind: "removeEntry", playlistId: "p", entryId: "tmp1" },
            { kind: "removeEntry", playlistId: "p", entryId: "s0" },
            { kind: "setLiked", trackId: "a", liked: true },
            { kind: "likeTracks", likes },
            { kind: "setLikedAt", trackId: "a", likedAt: "y" },
            { kind: "replaceTrackIds", changes: [["a", "b"]] },
            { kind: "deletePlaylist", playlistId: "p" },
        ];
        await expect(flushOps(client, ops)).resolves.toEqual({ done: ops.length, remaining: [] });
        expect(client.createPlaylist).toHaveBeenCalledWith("Mix", "d", "p");
        expect(client.renamePlaylist).toHaveBeenCalledWith("p", "New");
        expect(client.addTracks).toHaveBeenCalledWith("p", ["a", "b"]);
        expect(client.moveEntry).toHaveBeenCalledWith("p", "s2", 0);
        expect(vi.mocked(client.removeEntry).mock.calls).toEqual([
            ["p", "s1"],
            ["p", "s0"],
        ]);
        expect(client.setLiked).toHaveBeenCalledWith("a", true);
        expect(client.importLikes).toHaveBeenCalledWith(likes);
        expect(client.setLikedAt).toHaveBeenCalledWith("a", "y");
        expect(client.replaceTrackIds).toHaveBeenCalledWith(new Map([["a", "b"]]));
        expect(client.deletePlaylist).toHaveBeenCalledWith("p");
    });

    it("stops at a network error and keeps the rest", async () => {
        const client = fakeClient({ renamePlaylist: vi.fn().mockRejectedValue(new ApiError("network", "down")) });
        const ops: OutboxOp[] = [
            { kind: "deletePlaylist", playlistId: "a" },
            { kind: "renamePlaylist", playlistId: "b", name: "n" },
            { kind: "deletePlaylist", playlistId: "c" },
        ];
        await expect(flushOps(client, ops)).resolves.toEqual({ done: 1, remaining: ops.slice(1) });
        expect(client.deletePlaylist).toHaveBeenCalledTimes(1);
    });

    it("drops ops the server refuses and carries on", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const client = fakeClient({ renamePlaylist: vi.fn().mockRejectedValue(new ApiError("notFound", "gone")) });
        const ops: OutboxOp[] = [
            { kind: "renamePlaylist", playlistId: "b", name: "n" },
            { kind: "deletePlaylist", playlistId: "c" },
        ];
        await expect(flushOps(client, ops)).resolves.toEqual({ done: 2, remaining: [] });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("renamePlaylist"));
        warn.mockRestore();
    });
});

describe("storage", () => {
    const op: OutboxOp = { kind: "setLiked", trackId: "a", liked: true };

    it("saves, loads and clears per server", () => {
        expect(loadOutbox("s1")).toEqual([]);
        saveOutbox("s1", [op]);
        expect(loadOutbox("s1")).toEqual([op]);
        expect(loadOutbox("s2")).toEqual([]);
        clearOutbox("s1");
        expect(storage.items.has("music-server-outbox-s1")).toBe(false);
    });

    it("treats corrupt or non-array contents as empty", () => {
        storage.items.set("music-server-outbox-s", "{not json");
        expect(loadOutbox("s")).toEqual([]);
        storage.items.set("music-server-outbox-s", '{"a":1}');
        expect(loadOutbox("s")).toEqual([]);
    });

    it("ignores a full storage", () => {
        storage.failWrites = true;
        expect(() => saveOutbox("s", [op])).not.toThrow();
        expect(() => clearOutbox("s")).not.toThrow();
    });
});
