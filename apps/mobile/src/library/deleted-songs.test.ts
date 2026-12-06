import type { Track } from "@music/shared-types";

const mockPlayer = { removeTrack: jest.fn() };
jest.mock("../playback/controller", () => ({ player: mockPlayer }));
const mockRefresh = jest.fn(async () => {});
jest.mock("./library-store", () => ({ refreshLibrary: () => mockRefresh() }));
const mockClient = {
    deletedSongs: jest.fn(async () => [] as unknown[]),
    deleteTrack: jest.fn(async (id: string) => ({ id, title: id, sourceId: "s", uri: "x", deletedAt: "2026-02-01", inTrash: true })),
    restoreDeletedSong: jest.fn(async (_id: string) => {}),
    forgetDeletedSong: jest.fn(async (_id: string) => {}),
};
jest.mock("../server/session", () => ({
    serverClient: jest.fn(async () => mockClient),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

const song = (id: string): Track => ({ id, title: `Song ${id}`, sourceId: "s", uri: `/m/${id}.m4a` });
const deleted = (id: string, deletedAt = "2026-01-01", extra: Record<string, unknown> = {}) => ({ ...song(id), deletedAt, inTrash: true, ...extra });
const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "Home", deviceId: "d" };

let d: typeof import("./deleted-songs");
let core: typeof import("../../test/fake-native").core;
let storage: typeof import("../platform/storage");
let useFolder: typeof import("./folder").useFolder;
let useToast: typeof import("../ui/toast-store").useToast;
/** The shared log's deleted songs, in peer mode. */
let peerDeleted: Record<string, unknown>[];

function load(settings: Record<string, unknown> = {}) {
    jest.resetModules();
    core = require("../../test/fake-native").core;
    core.reset();
    require("../settings").updateSettings({ server: null, peer: false, toasts: true, ...settings });
    storage = require("../platform/storage");
    useFolder = require("./folder").useFolder;
    useToast = require("../ui/toast-store").useToast;
    peerDeleted = [];
    core.handle("peerDocument", () => ({ playlists: [], likedTracks: [], deletedSongs: peerDeleted }));
    core.handle("peerRun", ({ command }) => {
        const c = command as { type: string; tracks?: Track[]; trackIds?: string[] };
        if (c.type === "deleteSongs") peerDeleted.push(...c.tracks!.map(t => ({ ...t, deletedAt: "2026-03-01" })));
        if (c.type === "restoreSongs") peerDeleted = peerDeleted.filter(s => !c.trackIds!.includes(s.id as string));
        return null;
    });
    d = require("./deleted-songs");
}

const shown = () => d.useDeletedSongs.getState().songs.map(s => s.id);
const toast = () => useToast.getState().message;
const inFolder = (...ids: string[]) => useFolder.setState({ paths: new Map(ids.map(id => [id, `/m/${id}.m4a`])) });

beforeEach(() => {
    jest.clearAllMocks();
});

describe("with a server", () => {
    beforeEach(() => load({ server }));

    it("lists the server's deleted songs, newest first, keeping them when offline", async () => {
        mockClient.deletedSongs.mockResolvedValueOnce([deleted("old", "2026-01-01"), deleted("new", "2026-02-01")]);
        await d.loadDeletedSongs();
        expect(shown()).toEqual(["new", "old"]);
        expect(d.useDeletedSongs.getState().loaded).toBe(true);
        mockClient.deletedSongs.mockRejectedValueOnce(new Error("offline"));
        await d.loadDeletedSongs();
        expect(shown()).toEqual(["new", "old"]);
    });

    it("deletes a song for every device", async () => {
        await d.deleteSong(song("a"));
        expect(mockClient.deleteTrack).toHaveBeenCalledWith("a");
        expect(mockPlayer.removeTrack).toHaveBeenCalledWith("a");
        expect(shown()).toEqual(["a"]);
        expect(toast()).toBe("Deleted “Song a”");
        expect(mockRefresh).toHaveBeenCalled();
    });

    it("says when deleting fails, and ignores a second tap while busy", async () => {
        let fail!: (e: Error) => void;
        mockClient.deleteTrack.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
        const first = d.deleteSong(song("a"));
        expect(d.useDeletedSongs.getState().busy.has("a")).toBe(true);
        await d.deleteSong(song("a"));
        expect(mockClient.deleteTrack).toHaveBeenCalledTimes(1);
        fail(new Error("Server is busy"));
        await first;
        expect(toast()).toBe("Couldn't delete “Song a”: Server is busy");
        expect(d.useDeletedSongs.getState().busy.size).toBe(0);
    });

    it("restores and forgets songs", async () => {
        d.useDeletedSongs.setState({ songs: [deleted("a"), deleted("b")] });
        await d.restoreSong(deleted("a"));
        expect(mockClient.restoreDeletedSong).toHaveBeenCalledWith("a");
        expect(shown()).toEqual(["b"]);
        expect(toast()).toBe("Restored “Song a”");
        await d.forgetSong(deleted("b"));
        expect(mockClient.forgetDeletedSong).toHaveBeenCalledWith("b");
        expect(shown()).toEqual([]);
    });

    it("says when restoring or forgetting fails, and ignores busy songs", async () => {
        mockClient.restoreDeletedSong.mockRejectedValueOnce(new Error("gone"));
        await d.restoreSong(deleted("a"));
        expect(toast()).toBe("Couldn't restore “Song a”: gone");
        mockClient.forgetDeletedSong.mockRejectedValueOnce(new Error("nope"));
        await d.forgetSong(deleted("a"));
        expect(toast()).toBe("Couldn't remove “Song a”: nope");
        d.useDeletedSongs.setState({ busy: new Set(["a"]) });
        await d.restoreSong(deleted("a"));
        await d.forgetSong(deleted("a"));
        expect(mockClient.restoreDeletedSong).toHaveBeenCalledTimes(1);
        expect(mockClient.forgetDeletedSong).toHaveBeenCalledTimes(1);
    });

    it("drops songs that came back from the phone's own list, without showing it", () => {
        storage.writeJson("music-deleted-songs", [deleted("a"), deleted("b")]);
        d.useDeletedSongs.setState({ songs: [deleted("server")] });
        d.dropReturnedSongs(new Set(["a"]));
        expect(storage.readJson("music-deleted-songs", []).map((s: Track) => s.id)).toEqual(["b"]);
        expect(shown()).toEqual(["server"]);
    });

    it("forgets the shown list", () => {
        d.useDeletedSongs.setState({ songs: [deleted("a")], loaded: true, busy: new Set(["a"]) });
        d.forgetDeletedSongs();
        expect(d.useDeletedSongs.getState()).toEqual({ songs: [], loaded: false, busy: new Set() });
    });
});

describe("without a server", () => {
    beforeEach(() => load());

    it("moves a folder song to Android's trash, after Android asks", async () => {
        inFolder("a");
        await d.deleteSong(song("a"));
        expect(core.native.trash).toHaveBeenCalledWith(["/m/a.m4a"]);
        expect(mockPlayer.removeTrack).toHaveBeenCalledWith("a");
        expect(d.useDeletedSongs.getState().songs[0]).toMatchObject({ id: "a", inTrash: true, trashUri: "content://trash/0" });
        expect(storage.readJson("music-deleted-songs", [])).toHaveLength(1);
        expect(toast()).toBe("Deleted “Song a”");
        await d.loadDeletedSongs();
        expect(shown()).toEqual(["a"]);
    });

    it("keeps the song when the user says no", async () => {
        inFolder("a");
        core.native.trash.mockResolvedValueOnce(null);
        await d.deleteSong(song("a"));
        expect(mockPlayer.removeTrack).not.toHaveBeenCalled();
        expect(shown()).toEqual([]);
    });

    it("lists a song Android deleted outright as not in the trash", async () => {
        inFolder("a");
        core.native.trash.mockResolvedValueOnce([""]);
        await d.deleteSong(song("a"));
        expect(d.useDeletedSongs.getState().songs[0]).toMatchObject({ inTrash: false });
        expect(d.useDeletedSongs.getState().songs[0]).not.toHaveProperty("trashUri");
    });

    it("can't delete a song that isn't in the folder", async () => {
        await d.deleteSong(song("a"));
        expect(toast()).toBe("Couldn't delete “Song a”: It isn't in the music folder");
    });

    it("puts a song back from Android's trash", async () => {
        storage.writeJson("music-deleted-songs", [deleted("a", "x", { trashUri: "content://t/a" })]);
        await d.restoreSong(deleted("a", "x", { trashUri: "content://t/a" }));
        expect(core.native.untrash).toHaveBeenCalledWith(["content://t/a"]);
        expect(shown()).toEqual([]);
        expect(toast()).toBe("Restored “Song a”");
        expect(mockRefresh).toHaveBeenCalled();
    });

    it("marks a song gone from Android's trash as not in it", async () => {
        storage.writeJson("music-deleted-songs", [deleted("a", "x", { trashUri: "content://t/a" }), deleted("b")]);
        core.native.untrash.mockRejectedValueOnce(new Error("emptied"));
        await d.restoreSong(deleted("a", "x", { trashUri: "content://t/a" }));
        expect(d.useDeletedSongs.getState().songs.find(s => s.id === "a")).toMatchObject({ inTrash: false });
        await d.restoreSong(deleted("b"));
        expect(core.native.untrash).toHaveBeenCalledTimes(1);
    });

    it("forgets a song, and drops ones that came back", async () => {
        storage.writeJson("music-deleted-songs", [deleted("a"), deleted("b"), deleted("c")]);
        await d.forgetSong(deleted("a"));
        expect(shown()).toEqual(["b", "c"]);
        d.dropReturnedSongs(new Set(["zzz"]));
        d.dropReturnedSongs(new Set(["b"]));
        expect(shown()).toEqual(["c"]);
    });

    it("does nothing about songs deleted elsewhere", async () => {
        await d.trashSongsDeletedElsewhere();
        expect(core.callsOf("peerDocument")).toEqual([]);
    });
});

describe("syncing with devices directly", () => {
    beforeEach(() => load({ peer: true }));

    it("shows the shared list, with where this phone's copies sit in the trash", async () => {
        peerDeleted = [deleted("a", "2026-01-01"), deleted("b", "2026-02-01")];
        storage.writeJson("music-peer-trash-uris", { a: "content://t/a" });
        expect(d.peerTrashUris()).toEqual({ a: "content://t/a" });
        await d.loadDeletedSongs();
        expect(d.useDeletedSongs.getState().songs).toEqual([
            expect.objectContaining({ id: "b", inTrash: false }),
            expect.objectContaining({ id: "a", inTrash: true, trashUri: "content://t/a" }),
        ]);
        d.resetPeerDeleted();
        expect(d.peerTrashUris()).toEqual({});
    });

    it("keeps the shown list when the node isn't up", async () => {
        core.handle("peerDocument", () => {
            throw new Error("down");
        });
        await d.loadDeletedSongs();
        expect(d.useDeletedSongs.getState().loaded).toBe(false);
    });

    it("deletes a folder song here and for the others", async () => {
        inFolder("a");
        await d.deleteSong({ ...song("a"), deletedAt: "junk", inTrash: true, trashUri: "junk" } as Track);
        expect(core.native.trash).toHaveBeenCalledWith(["/m/a.m4a"]);
        expect(core.callsOf("peerRun")[0].command).toEqual({ type: "deleteSongs", tracks: [song("a")] });
        expect(d.peerTrashUris()).toEqual({ a: "content://trash/0" });
        expect(shown()).toEqual(["a"]);
        expect(toast()).toBe("Deleted “Song a”");
    });

    it("deletes a folder song Android removed outright", async () => {
        inFolder("a");
        core.native.trash.mockResolvedValueOnce([""]);
        await d.deleteSong(song("a"));
        expect(d.peerTrashUris()).toEqual({});
    });

    it("deletes another device's song from theirs", async () => {
        await d.deleteSong(song("theirs"));
        expect(core.native.trash).not.toHaveBeenCalled();
        expect(mockPlayer.removeTrack).toHaveBeenCalledWith("theirs");
        expect(shown()).toEqual(["theirs"]);
        expect(toast()).toBe("Deleted “Song theirs”");
    });

    it("restores a song from the trash for everyone, or drops a lost trash entry", async () => {
        peerDeleted = [deleted("a"), deleted("b")];
        storage.writeJson("music-peer-trash-uris", { a: "content://t/a", b: "content://t/b" });
        await d.restoreSong({ ...deleted("a"), trashUri: "content://t/a" });
        expect(core.callsOf("peerRun")[0].command).toEqual({ type: "restoreSongs", trackIds: ["a"] });
        expect(shown()).toEqual(["b"]);
        expect(toast()).toBe("Restored “Song a”");

        core.native.untrash.mockResolvedValueOnce(false);
        await d.restoreSong({ ...deleted("b"), trashUri: "content://t/b" });
        expect(d.peerTrashUris()).toEqual({});
        expect(shown()).toEqual(["b"]);
    });

    it("forgets a song for everyone, even when the node isn't up", async () => {
        peerDeleted = [deleted("a")];
        await d.forgetSong(deleted("a"));
        expect(shown()).toEqual([]);
        core.handle("peerRun", () => {
            throw new Error("down");
        });
        core.handle("peerDocument", () => {
            throw new Error("down");
        });
        await d.forgetSong(deleted("b"));
    });

    it("puts back songs this phone deleted that returned to the folder", async () => {
        inFolder("a");
        await d.deleteSong(song("a"));
        peerDeleted.push(deleted("other"));
        await d.loadDeletedSongs();
        d.dropReturnedSongs(new Set(["a", "other"]));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(core.callsOf("peerRun").at(-1)!.command).toEqual({ type: "restoreSongs", trackIds: ["a"] });
        expect(shown()).toEqual(["other"]);
        d.dropReturnedSongs(new Set(["zzz"]));
    });

    describe("songs deleted on other devices", () => {
        it("moves this phone's copies to the trash, once", async () => {
            inFolder("a", "b");
            peerDeleted = [deleted("a"), deleted("b"), deleted("not-here")];
            await d.trashSongsDeletedElsewhere();
            expect(core.native.trash).toHaveBeenCalledWith(["/m/a.m4a", "/m/b.m4a"]);
            expect(mockPlayer.removeTrack.mock.calls).toEqual([["a"], ["b"]]);
            expect(toast()).toBe("2 songs deleted on other devices were moved to the trash");
            expect(d.peerTrashUris()).toEqual({ a: "content://trash/0", b: "content://trash/1" });
            expect(mockRefresh).toHaveBeenCalled();
            // Dealt with: a song put back by hand stays.
            await d.trashSongsDeletedElsewhere();
            expect(core.native.trash).toHaveBeenCalledTimes(1);
        });

        it("names a single song, and skips empty trash uris", async () => {
            inFolder("a");
            peerDeleted = [deleted("a")];
            core.native.trash.mockResolvedValueOnce([""]);
            await d.trashSongsDeletedElsewhere();
            expect(toast()).toBe("“Song a” was deleted on another device");
            expect(d.peerTrashUris()).toEqual({});
        });

        it("doesn't ask again about songs the user kept", async () => {
            inFolder("a");
            peerDeleted = [deleted("a")];
            core.native.trash.mockResolvedValueOnce(null);
            await d.trashSongsDeletedElsewhere();
            await d.trashSongsDeletedElsewhere();
            expect(core.native.trash).toHaveBeenCalledTimes(1);
            expect(mockPlayer.removeTrack).not.toHaveBeenCalled();
            core.native.trash.mockRejectedValueOnce(new Error("x"));
        });

        it("runs one at a time, and logs failures", async () => {
            jest.spyOn(console, "warn").mockImplementation(() => {});
            let answer!: () => void;
            const empty = { playlists: [], likedTracks: [], deletedSongs: [] };
            let calls = 0;
            // Only the first answer waits.
            core.handle("peerDocument", () => (++calls === 1 ? new Promise(resolve => (answer = () => resolve(empty))) : empty));
            const first = d.trashSongsDeletedElsewhere();
            await d.trashSongsDeletedElsewhere();
            await new Promise(resolve => setTimeout(resolve, 0));
            answer();
            await first;
            expect(core.callsOf("peerDocument")).toHaveLength(2);
            core.handle("peerDocument", () => {
                throw new Error("down");
            });
            await d.trashSongsDeletedElsewhere();
            expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Couldn't deal with songs deleted on other devices"));
        });
    });
});
