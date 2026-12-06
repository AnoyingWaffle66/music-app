import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { flush, resetStore, track } from "../test/fixtures";
import { invokeCalls, onInvoke } from "../test/tauri";
import {
    fromServerDeletedSong,
    peerHandledIds,
    refreshDeletedSongs,
    savePeerHandledIds,
    switchDeletedSongsToCurrentMode,
    useDeletedSongsStore,
} from "./deleted-songs-store";
import { useLibraryStore } from "./library-store";

const client = { deletedSongs: vi.fn(), forgetDeletedSong: vi.fn() };
vi.mock("../server/server-session", () => ({ serverClient: async () => client }));

const state = () => useDeletedSongsStore.getState();
const ids = () => state().songs.map(s => s.id);

beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    useDeletedSongsStore.setState({ songs: [], byId: new Map(), source: "local" });
    resetStore(useLibraryStore);
    mergeSettings({ peer: false, server: null });
    client.deletedSongs.mockReset().mockResolvedValue([]);
    client.forgetDeletedSong.mockReset().mockResolvedValue(undefined);
    return () => vi.restoreAllMocks();
});

describe("local list", () => {
    it("adds a song with only its track fields and saves it", () => {
        state().add({ ...track({ id: "a", title: "A" }), extra: "dropped" } as never);
        state().add(track({ id: "b" }));
        state().add(track({ id: "a", title: "A again" }));
        expect(ids()).toEqual(["a", "b"]);
        expect(state().byId.get("a")).not.toHaveProperty("extra");
        expect(state().byId.get("a")?.deletedAt).toEqual(expect.any(String));
        const saved = JSON.parse(localStorage.getItem("music-deleted-songs")!);
        expect(saved.map((s: { id: string }) => s.id)).toEqual(["a", "b"]);
    });

    it("removes songs, ignoring unknown ids", () => {
        state().add(track({ id: "a" }));
        const before = state();
        state().remove(["zz"]);
        expect(state()).toBe(before);
        state().remove(["a"]);
        expect(ids()).toEqual([]);
    });

    it("adds songs the server deleted without saving them here", () => {
        state().addFromServer({ ...track({ id: "s" }), deletedAt: "x" });
        state().addFromServer({ ...track({ id: "s" }), deletedAt: "y" });
        expect(state().songs).toHaveLength(1);
        expect(state().songs[0].deletedAt).toBe("y");
        expect(localStorage.getItem("music-deleted-songs")).toBeNull();
    });

    it("ignores a full storage", () => {
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        expect(() => state().add(track())).not.toThrow();
    });

    it("loads the saved list, skipping bad entries", async () => {
        localStorage.setItem(
            "music-deleted-songs",
            JSON.stringify([{ id: "a", title: "A", uri: "/a", sourceId: "local", deletedAt: "x" }, { id: 1 }, null])
        );
        useDeletedSongsStore.setState({ source: "server" });
        await switchDeletedSongsToCurrentMode();
        expect(ids()).toEqual(["a"]);

        localStorage.setItem("music-deleted-songs", "{bad");
        useDeletedSongsStore.setState({ source: "server" });
        await switchDeletedSongsToCurrentMode();
        expect(ids()).toEqual([]);

        localStorage.setItem("music-deleted-songs", '{"not":"array"}');
        await switchDeletedSongsToCurrentMode();
        expect(ids()).toEqual([]);
    });

    it("has nothing to refresh", async () => {
        await refreshDeletedSongs();
        expect(client.deletedSongs).not.toHaveBeenCalled();
    });
});

describe("server list", () => {
    it("converts server songs to playable uris", () => {
        expect(fromServerDeletedSong({ ...track({ id: "x" }), uri: "a/b.flac", deletedAt: "d", inTrash: true }).uri).toBe("musicserver:x.flac");
    });

    it("loads the server's list when the library becomes the server's", async () => {
        client.deletedSongs.mockResolvedValue([{ ...track({ id: "s" }), uri: "s.mp3", deletedAt: "d", inTrash: true }]);
        state().add(track({ id: "local-only" }));
        useLibraryStore.setState({ source: "server" });
        expect(state().source).toBe("server");
        await flush();
        expect(ids()).toEqual(["s"]);
        await refreshDeletedSongs();
        expect(client.deletedSongs).toHaveBeenCalledTimes(2);
    });

    it("forgets removed songs on the server", async () => {
        useDeletedSongsStore.setState({ source: "server" });
        state().addFromServer({ ...track({ id: "s" }), deletedAt: "d" });
        state().remove(["s"]);
        await flush();
        expect(client.forgetDeletedSong).toHaveBeenCalledWith("s");
        expect(localStorage.getItem("music-deleted-songs")).toBeNull();
    });

    it("logs failures", async () => {
        client.deletedSongs.mockRejectedValue(new Error("down"));
        useDeletedSongsStore.setState({ source: "server" });
        await refreshDeletedSongs();
        client.forgetDeletedSong.mockRejectedValue(new Error("down"));
        state().addFromServer({ ...track({ id: "s" }), deletedAt: "d" });
        state().remove(["s"]);
        await flush();
        expect(console.error).toHaveBeenCalledTimes(2);
    });

    it("drops a late answer after leaving server mode", async () => {
        let resolve!: (songs: unknown[]) => void;
        client.deletedSongs.mockImplementation(() => new Promise(r => (resolve = r)));
        useDeletedSongsStore.setState({ source: "server" });
        const loading = refreshDeletedSongs();
        await flush();
        useDeletedSongsStore.setState({ source: "local" });
        resolve([{ ...track({ id: "s" }), uri: "s.mp3", deletedAt: "d", inTrash: true }]);
        await loading;
        expect(ids()).toEqual([]);
    });
});

describe("peer list", () => {
    beforeEach(() => mergeSettings({ peer: true }));

    it("loads the shared list and sends changes to the log", async () => {
        onInvoke("peer_document", { deletedSongs: [{ ...track({ id: "p" }), deletedAt: "d" }, { bad: true }] });
        onInvoke("peer_run", null);
        await switchDeletedSongsToCurrentMode();
        expect(state().source).toBe("peer");
        expect(ids()).toEqual(["p"]);

        state().add(track({ id: "n" }));
        expect(peerHandledIds().has("n")).toBe(true);
        state().remove(["n"]);
        await flush();
        expect(invokeCalls("peer_run").map(args => (args!.command as { type: string }).type)).toEqual(["deleteSongs", "restoreSongs"]);
        expect((invokeCalls("peer_run")[0]!.command as { tracks: object[] }).tracks[0]).not.toHaveProperty("deletedAt");
        expect(localStorage.getItem("music-deleted-songs")).toBeNull();
    });

    it("logs failures to load or change the shared list", async () => {
        onInvoke("peer_document", () => Promise.reject("no log"));
        onInvoke("peer_run", () => Promise.reject("no log"));
        await switchDeletedSongsToCurrentMode();
        await refreshDeletedSongs();
        state().add(track({ id: "n" }));
        await flush();
        expect(console.error).toHaveBeenCalledTimes(3);
    });

    it("drops a late answer after leaving peer mode", async () => {
        let resolve!: (doc: unknown) => void;
        onInvoke("peer_document", () => new Promise(r => (resolve = r)));
        const loading = switchDeletedSongsToCurrentMode();
        useDeletedSongsStore.setState({ source: "local" });
        resolve({ deletedSongs: [{ ...track({ id: "p" }), deletedAt: "d" }] });
        await loading;
        expect(ids()).toEqual([]);
    });

    it("tracks handled ids, tolerating bad storage", () => {
        savePeerHandledIds(new Set(["a"]));
        expect([...peerHandledIds()]).toEqual(["a"]);
        localStorage.setItem("music-peer-deleted-handled", "{");
        expect(peerHandledIds().size).toBe(0);
        localStorage.setItem("music-peer-deleted-handled", '{"x":1}');
        expect(peerHandledIds().size).toBe(0);
        localStorage.setItem("music-peer-deleted-handled", '["a", 3]');
        expect([...peerHandledIds()]).toEqual(["a"]);
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        expect(() => savePeerHandledIds(new Set())).not.toThrow();
    });

    it("only brings back songs this device dealt with", async () => {
        onInvoke("peer_document", { deletedSongs: [] });
        onInvoke("peer_run", null);
        await switchDeletedSongsToCurrentMode();
        useDeletedSongsStore.setState({ songs: [{ ...track({ id: "elsewhere" }), deletedAt: "d" }], byId: new Map() });
        state().add(track({ id: "here" }));
        const library = [track({ id: "elsewhere" }), track({ id: "here" })];
        useLibraryStore.setState({ byId: new Map(library.map(t => [t.id, t])) });
        expect(ids()).toEqual(["elsewhere"]);
    });
});

describe("reacting to the library", () => {
    it("forgets a deleted song that's back in the library", () => {
        state().add(track({ id: "a" }));
        state().add(track({ id: "b" }));
        useLibraryStore.setState({ tracks: [] }); // byId unchanged: nothing happens
        expect(ids()).toEqual(["b", "a"]);
        const back = track({ id: "a" });
        useLibraryStore.setState({ byId: new Map([["a", back]]) });
        expect(ids()).toEqual(["b"]);
    });

    it("reloads the local list when a local library finishes loading", () => {
        localStorage.setItem("music-deleted-songs", JSON.stringify([{ id: "a", title: "A", uri: "/a", sourceId: "local", deletedAt: "x" }]));
        useDeletedSongsStore.setState({ source: "server" });
        useLibraryStore.setState({ status: "ready" });
        expect(ids()).toEqual(["a"]);
    });
});
