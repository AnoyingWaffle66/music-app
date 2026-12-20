import { ApiError, type ApiClient, type Collections } from "@music/api-client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { loadOutbox, saveOutbox } from "./offline-outbox";
import { ServerUserLibraryStore } from "./server-store";
import { collections, MemoryStorage, playlist, setupPlatform } from "./test/helpers";

const offline = () => new ApiError("network", "down");

/** A fake server holding collections, answering like the real one. */
function fakeServer(initial: Collections = collections()) {
    const state = { online: true, data: structuredClone(initial) };
    const guard = <T>(fn: (...args: never[]) => T) =>
        vi.fn(async (...args: never[]) => {
            if (!state.online) throw offline();
            return fn(...args);
        });
    const find = (id: string) => {
        const found = state.data.playlists.find(p => p.id === id);
        if (!found) throw new ApiError("notFound", "No such playlist.");
        return found;
    };
    let entry = 0;
    const client = {
        collections: guard(() => structuredClone(state.data)),
        createPlaylist: guard((name: string, _d: string | undefined, id: string) => {
            const p = playlist(id, [], { name });
            state.data.playlists.push(p);
            return structuredClone(p);
        }),
        renamePlaylist: guard((id: string, name: string) => {
            const p = find(id);
            p.name = name;
            return structuredClone(p);
        }),
        deletePlaylist: guard((id: string) => {
            state.data.playlists = state.data.playlists.filter(p => p.id !== id);
        }),
        addTracks: guard((id: string, trackIds: string[]) => {
            const p = find(id);
            for (const trackId of trackIds) p.entries.push({ entryId: `srv${++entry}`, trackId, addedAt: "x" });
            return structuredClone(p);
        }),
        removeEntry: guard((id: string, entryId: string) => {
            const p = find(id);
            p.entries = p.entries.filter(e => e.entryId !== entryId);
            return structuredClone(p);
        }),
        moveEntry: guard((id: string) => structuredClone(find(id))),
        setLiked: guard((trackId: string, liked: boolean) => {
            state.data.likes = liked ? [...state.data.likes, { trackId, likedAt: "x" }] : state.data.likes.filter(l => l.trackId !== trackId);
            return structuredClone(state.data.likes);
        }),
        setLikedAt: guard((trackId: string, likedAt: string) => {
            state.data.likes = state.data.likes.map(l => (l.trackId === trackId ? { ...l, likedAt } : l));
            return structuredClone(state.data.likes);
        }),
        importLikes: guard((likes: { trackId: string; likedAt: string }[]) => {
            state.data.likes = [...state.data.likes, ...likes];
            return structuredClone(state.data.likes);
        }),
        replaceTrackIds: guard(() => true),
    };
    return { state, client: client as unknown as ApiClient & typeof client };
}

let storage: MemoryStorage;
let outboxChanged: Mock<() => void>;

beforeEach(() => {
    outboxChanged = vi.fn();
    storage = setupPlatform(outboxChanged);
});

afterEach(() => {
    vi.useRealTimers();
});

function storeFor(server: ReturnType<typeof fakeServer>) {
    return new ServerUserLibraryStore("srv", async () => server.client);
}

describe("online", () => {
    it("loads both lists in one request and keeps an offline copy", async () => {
        const server = fakeServer(collections([playlist("p")], [["a", "x"]]));
        const store = storeFor(server);
        expect(store.userId).toBe("srv");
        expect((await store.listPlaylists()).map(p => p.id)).toEqual(["p"]);
        expect(await store.listLikedTracks()).toEqual([{ trackId: "a", likedAt: "x" }]);
        expect(server.client.collections).toHaveBeenCalledTimes(1);
        expect(JSON.parse(storage.getItem("music-server-collections-srv")!).playlists[0].id).toBe("p");
    });

    it("asks the server again after the shared load expires or is invalidated", async () => {
        vi.useFakeTimers();
        const server = fakeServer();
        const store = storeFor(server);
        await store.listPlaylists();
        await vi.advanceTimersByTimeAsync(1100);
        await store.listPlaylists();
        expect(server.client.collections).toHaveBeenCalledTimes(2);
        store.invalidate();
        await store.listPlaylists();
        expect(server.client.collections).toHaveBeenCalledTimes(3);
    });

    it("sends changes straight to the server and updates the copy", async () => {
        const server = fakeServer(collections([playlist("p")]));
        const store = storeFor(server);
        const created = await store.createPlaylist("Mix", "d");
        expect(created).toMatchObject({ id: "uuid-1", name: "Mix" });
        expect(server.client.createPlaylist).toHaveBeenCalledWith("Mix", "d", "uuid-1");

        await store.renamePlaylist("p", "Renamed");
        await store.addTracks("p", ["t1", "t2"]);
        await store.removeEntry("p", "srv1");
        await store.moveEntry("p", "srv2", 0);
        await store.deletePlaylist("uuid-1");
        expect(server.state.data.playlists.map(p => [p.id, p.name, p.entries.map(e => e.trackId)])).toEqual([["p", "Renamed", ["t2"]]]);

        const saved = JSON.parse(storage.getItem("music-server-collections-srv")!) as Collections;
        expect(saved.playlists.map(p => [p.id, p.name])).toEqual([["p", "Renamed"]]);

        await store.setLiked("t1", true);
        await store.likeTracks([{ trackId: "t2", likedAt: "y" }]);
        expect(await store.setLikedAt("t1", "z")).toEqual([
            { trackId: "t1", likedAt: "z" },
            { trackId: "t2", likedAt: "y" },
        ]);
        expect(await store.replaceTrackId("t1", "t9")).toBe(true);
        expect(store.pending()).toBe(0);
        expect(outboxChanged).not.toHaveBeenCalled();
    });

    it("rethrows errors that aren't about the connection", async () => {
        const server = fakeServer();
        const store = storeFor(server);
        await expect(store.renamePlaylist("missing", "x")).rejects.toMatchObject({ kind: "notFound" });
        expect(store.pending()).toBe(0);
    });

    it("rethrows load errors that aren't about the connection", async () => {
        const server = fakeServer();
        server.client.collections.mockRejectedValueOnce(new ApiError("unauthorized", "no"));
        await expect(storeFor(server).listPlaylists()).rejects.toMatchObject({ kind: "unauthorized" });
    });
});

describe("offline", () => {
    it("shows the saved copy when the server can't be reached", async () => {
        const server = fakeServer(collections([playlist("p")]));
        const store = storeFor(server);
        await store.listPlaylists();
        server.state.online = false;
        store.invalidate();
        expect((await store.listPlaylists()).map(p => p.id)).toEqual(["p"]);
    });

    it("starts empty without a saved copy, or with a corrupt one", async () => {
        const server = fakeServer();
        server.state.online = false;
        const store = storeFor(server);
        expect(await store.listPlaylists()).toEqual([]);
        storage.items.set("music-server-collections-srv", "{bad");
        store.invalidate();
        expect(await store.listLikedTracks()).toEqual([]);
    });

    it("queues changes, applies them to the copy and flushes them in order", async () => {
        const server = fakeServer(collections([playlist("p")]));
        const store = storeFor(server);
        await store.listPlaylists();
        server.state.online = false;

        const made = await store.createPlaylist("Offline");
        expect(made.id).toBe("uuid-1");
        const withSongs = await store.addTracks("uuid-1", ["a", "b"]);
        const [first] = withSongs.entries;
        await store.removeEntry("uuid-1", first.entryId);
        await store.renamePlaylist("p", "R");
        await store.moveEntry("uuid-1", withSongs.entries[1].entryId, 0);
        await store.setLiked("a", true);
        await store.setLikedAt("a", "2026");
        await store.likeTracks([{ trackId: "b", likedAt: "1" }]);
        expect(await store.replaceTrackIds(new Map([["b", "c"]]))).toBe(true);
        await store.deletePlaylist("p");

        expect(store.pending()).toBe(10);
        expect(outboxChanged).toHaveBeenCalledTimes(10);
        const copy = await store.listPlaylists();
        // The id replacement (b → c) applies to playlist entries too.
        expect(copy.map(p => [p.id, p.entries.map(e => e.trackId)])).toEqual([["uuid-1", ["c"]]]);
        expect(await store.listLikedTracks()).toEqual([
            { trackId: "a", likedAt: "2026" },
            { trackId: "c", likedAt: "1" },
        ]);

        // Back online: queued behind the others, a new change still waits.
        server.state.online = true;
        await store.setLiked("z", true);
        expect(server.client.setLiked).not.toHaveBeenCalledWith("z", true);
        expect(store.pending()).toBe(11);

        await expect(store.flush()).resolves.toBe(11);
        expect(store.pending()).toBe(0);
        expect(server.state.data.playlists.map(p => [p.id, p.name, p.entries.map(e => e.trackId)])).toEqual([["uuid-1", "Offline", ["b"]]]);
        // The temporary entry id was mapped to the server's when removing.
        expect(server.client.removeEntry).toHaveBeenCalledWith("uuid-1", "srv1");
    });

    it("flushes nothing when nothing is queued, and shares a running flush", async () => {
        const server = fakeServer();
        const store = storeFor(server);
        await expect(store.flush()).resolves.toBe(0);

        saveOutbox("srv", [{ kind: "setLiked", trackId: "a", liked: true }]);
        const [x, y] = [store.flush(), store.flush()];
        expect(x).toBe(y);
        await expect(x).resolves.toBe(1);
    });

    it("keeps unsent changes and ones queued while flushing", async () => {
        const server = fakeServer();
        const store = storeFor(server);
        saveOutbox("srv", [
            { kind: "setLiked", trackId: "a", liked: true },
            { kind: "setLiked", trackId: "b", liked: true },
        ]);
        server.client.setLiked.mockImplementationOnce(async () => {
            // A change made while the flush is running.
            saveOutbox("srv", [...loadOutbox("srv"), { kind: "setLiked", trackId: "c", liked: true }]);
            return [];
        });
        server.client.setLiked.mockRejectedValueOnce(offline());
        await expect(store.flush()).resolves.toBe(1);
        expect(loadOutbox("srv").map(op => (op as { trackId: string }).trackId)).toEqual(["b", "c"]);
    });

    it("shows queued changes on top of a fresh load, skipping ones that no longer apply", async () => {
        const server = fakeServer(collections([playlist("p")]));
        const store = storeFor(server);
        saveOutbox("srv", [
            { kind: "renamePlaylist", playlistId: "gone", name: "x" },
            { kind: "renamePlaylist", playlistId: "p", name: "Pending" },
        ]);
        expect((await store.listPlaylists()).map(p => p.name)).toEqual(["Pending"]);
    });

    it("survives a full storage", async () => {
        const server = fakeServer(collections([playlist("p")]));
        const store = storeFor(server);
        storage.failWrites = true;
        expect((await store.listPlaylists()).map(p => p.id)).toEqual(["p"]);
        await expect(store.renamePlaylist("p", "x")).resolves.toMatchObject({ name: "x" });
    });

    it("throws notFound for an offline change to a playlist it doesn't have", async () => {
        const server = fakeServer();
        server.state.online = false;
        const store = storeFor(server);
        await expect(store.renamePlaylist("nope", "x")).rejects.toMatchObject({ kind: "notFound" });
    });
});
