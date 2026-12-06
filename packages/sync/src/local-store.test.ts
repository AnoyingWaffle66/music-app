import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalJsonUserLibraryStore, UserLibraryLoadError, type UserLibraryFile } from "./local-store";
import { setupPlatform } from "./test/helpers";

class MemoryFile implements UserLibraryFile {
    contents = new Map<string, string>();
    failNextWrite = false;
    writes = 0;
    async read(userId: string) {
        return this.contents.get(userId) ?? null;
    }
    async write(userId: string, contents: string) {
        this.writes++;
        if (this.failNextWrite) {
            this.failNextWrite = false;
            throw new Error("disk full");
        }
        this.contents.set(userId, contents);
    }
}

let file: MemoryFile;
let store: LocalJsonUserLibraryStore;

beforeEach(() => {
    setupPlatform();
    vi.useFakeTimers({ now: new Date("2026-02-02T00:00:00.000Z") });
    file = new MemoryFile();
    store = new LocalJsonUserLibraryStore("local", file);
    return () => vi.useRealTimers();
});

const saved = () => JSON.parse(file.contents.get("local")!);

describe("LocalJsonUserLibraryStore", () => {
    it("starts empty without a file", async () => {
        expect(await store.listPlaylists()).toEqual([]);
        expect(await store.listLikedTracks()).toEqual([]);
        expect(file.writes).toBe(0);
    });

    it("creates, renames, fills, reorders and deletes playlists", async () => {
        const created = await store.createPlaylist("Mix", "desc");
        expect(created).toMatchObject({ id: "uuid-1", ownerId: "local", name: "Mix", description: "desc", entries: [] });
        const plain = await store.createPlaylist("Plain");
        expect(plain).not.toHaveProperty("description");

        await store.renamePlaylist("uuid-1", "Renamed");
        const filled = await store.addTracks("uuid-1", ["a", "b", "c"]);
        expect(filled.entries.map(e => [e.entryId, e.trackId])).toEqual([
            ["uuid-3", "a"],
            ["uuid-4", "b"],
            ["uuid-5", "c"],
        ]);
        await store.moveEntry("uuid-1", "uuid-5", 0);
        const removed = await store.removeEntry("uuid-1", "uuid-3");
        expect(removed.entries.map(e => e.trackId)).toEqual(["c", "b"]);
        await store.deletePlaylist("uuid-2");

        expect(saved()).toMatchObject({ version: 1, userId: "local" });
        expect(saved().playlists.map((p: { name: string }) => p.name)).toEqual(["Renamed"]);
        const listed = await store.listPlaylists();
        expect(listed[0].entries.map(e => e.trackId)).toEqual(["c", "b"]);
    });

    it("hands out copies, not the document itself", async () => {
        const created = await store.createPlaylist("Mix");
        created.name = "changed";
        const [listed] = await store.listPlaylists();
        expect(listed.name).toBe("Mix");
        listed.entries.push({ entryId: "x", trackId: "y", addedAt: "z" });
        expect((await store.listPlaylists())[0].entries).toEqual([]);
    });

    it("doesn't touch updatedAt when a move changes nothing", async () => {
        await store.createPlaylist("Mix");
        await store.addTracks("uuid-1", ["a"]);
        vi.setSystemTime(new Date("2026-03-03T00:00:00.000Z"));
        const moved = await store.moveEntry("uuid-1", "uuid-2", 0);
        expect(moved.updatedAt).toBe("2026-02-02T00:00:00.000Z");
    });

    it("throws for a missing playlist", async () => {
        await expect(store.renamePlaylist("nope", "x")).rejects.toThrow("Playlist not found: nope");
    });

    it("likes, unlikes, re-dates and imports likes", async () => {
        await store.setLiked("a", true);
        await store.setLiked("a", true);
        await store.setLiked("b", true);
        await store.setLiked("b", false);
        await store.setLiked("zz", false);
        expect(await store.setLikedAt("a", "later")).toEqual([{ trackId: "a", likedAt: "later" }]);
        expect(await store.setLikedAt("missing", "x")).toEqual([{ trackId: "a", likedAt: "later" }]);
        expect(
            await store.likeTracks([
                { trackId: "a", likedAt: "ignored" },
                { trackId: "c", likedAt: "1" },
                { trackId: "c", likedAt: "2" },
            ])
        ).toEqual([
            { trackId: "a", likedAt: "later" },
            { trackId: "c", likedAt: "1" },
        ]);
        expect(await store.listLikedTracks()).toHaveLength(2);
    });

    it("replaces track ids, merging likes and reporting changes", async () => {
        await store.createPlaylist("Mix");
        await store.addTracks("uuid-1", ["old", "keep"]);
        await store.likeTracks([
            { trackId: "old", likedAt: "1" },
            { trackId: "new", likedAt: "2" },
            { trackId: "keep", likedAt: "3" },
        ]);
        expect(await store.replaceTrackId("old", "new")).toBe(true);
        expect((await store.listPlaylists())[0].entries.map(e => e.trackId)).toEqual(["new", "keep"]);
        expect(await store.listLikedTracks()).toEqual([
            { trackId: "new", likedAt: "1" },
            { trackId: "keep", likedAt: "3" },
        ]);
        expect(await store.replaceTrackIds(new Map([["keep", "keep"], ["absent", "x"]]))).toBe(false);
    });

    it("reloads from disk after a failed write and rethrows", async () => {
        await store.createPlaylist("Saved");
        file.failNextWrite = true;
        await expect(store.createPlaylist("Lost")).rejects.toThrow("disk full");
        expect((await store.listPlaylists()).map(p => p.name)).toEqual(["Saved"]);
        // The chain keeps working.
        await store.createPlaylist("After");
        expect(saved().playlists).toHaveLength(2);
    });

    it("runs writes one at a time in call order", async () => {
        const results = await Promise.all([store.createPlaylist("A"), store.createPlaylist("B"), store.setLiked("x", true)]);
        expect(results[1]).toMatchObject({ name: "B" });
        expect(saved().playlists.map((p: { name: string }) => p.name)).toEqual(["A", "B"]);
        expect(saved().likedTracks).toHaveLength(1);
    });

    it.each([
        ["not JSON", "{oops", "not valid JSON"],
        ["the wrong shape", JSON.stringify({ version: 1 }), "unexpected shape"],
        ["from a newer app", JSON.stringify({ version: 9, userId: "local", playlists: [], likedTracks: [] }), "newer version"],
        ["someone else's", JSON.stringify({ version: 1, userId: "bob", playlists: [], likedTracks: [] }), 'belongs to user "bob"'],
    ])("refuses a file that is %s and never overwrites it", async (_, contents, message) => {
        file.contents.set("local", contents);
        await expect(store.listPlaylists()).rejects.toThrow(UserLibraryLoadError);
        await expect(store.listLikedTracks()).rejects.toThrow(message);
        await expect(store.createPlaylist("x")).rejects.toThrow(UserLibraryLoadError);
        expect(file.contents.get("local")).toBe(contents);
        expect(new UserLibraryLoadError("m").name).toBe("UserLibraryLoadError");
    });

    it("loads an existing document", async () => {
        file.contents.set(
            "local",
            JSON.stringify({
                version: 1,
                userId: "local",
                playlists: [{ id: "p", ownerId: "local", name: "P", createdAt: "c", updatedAt: "u", entries: [] }],
                likedTracks: [{ trackId: "a", likedAt: "x" }],
            })
        );
        expect((await store.listPlaylists())[0].name).toBe("P");
        expect(await store.listLikedTracks()).toEqual([{ trackId: "a", likedAt: "x" }]);
    });
});
