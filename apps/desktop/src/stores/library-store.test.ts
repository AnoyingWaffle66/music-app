import { ApiError } from "@music/api-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { flush, resetStore, track } from "../test/fixtures";
import { dialogOpen, invokeCalls, onInvoke } from "../test/tauri";
import { isServerLibrary, isServerTrack, resolveTracks, serverTrackUri, useLibraryStore } from "./library-store";

const library = vi.fn();
vi.mock("../server/server-session", () => ({
    serverClient: async () => ({ library }),
    describeServerError: (error: unknown) => `described: ${error}`,
}));
const migrateLegacyTrackIds = vi.fn(async (_tracks: unknown) => {});
vi.mock("../track-id-migration", () => ({ migrateLegacyTrackIds: (tracks: unknown) => migrateLegacyTrackIds(tracks) }));

const connection = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "n", deviceId: "d" };

beforeEach(() => {
    resetStore(useLibraryStore);
    mergeSettings({ server: null, musicFolder: null });
    library.mockReset();
    migrateLegacyTrackIds.mockClear();
});

const titles = () => useLibraryStore.getState().tracks.map(t => t.title);

describe("helpers", () => {
    it("builds server uris from the server path's extension", () => {
        expect(serverTrackUri("abc", "Artist/Song.FLAC")).toBe("musicserver:abc.flac");
        expect(serverTrackUri("abc", "no-extension")).toBe("musicserver:abc.mp3");
        expect(isServerTrack({ uri: "musicserver:a.mp3" })).toBe(true);
        expect(isServerTrack({ uri: "/m/a.mp3" })).toBe(false);
    });

    it("resolves ids, dropping missing ones", () => {
        const a = track({ id: "a" });
        expect(resolveTracks(["a", "x", "a"], new Map([["a", a]]))).toEqual([a, a]);
    });
});

describe("scan", () => {
    it("scans a folder, migrates ids and publishes the library", async () => {
        const songs = [track({ id: "a", title: "A" })];
        onInvoke("scan_music_folder", songs);
        await expect(useLibraryStore.getState().scan("/m")).resolves.toEqual(songs);
        expect(migrateLegacyTrackIds).toHaveBeenCalledWith(songs);
        expect(useLibraryStore.getState()).toMatchObject({ status: "ready", source: "local", musicFolder: "/m", offline: false });
        expect(useLibraryStore.getState().byId.get("a")).toBe(songs[0]);
        expect(isServerLibrary()).toBe(false);
    });

    it("reports a failed scan", async () => {
        onInvoke("scan_music_folder", () => Promise.reject("no folder"));
        await expect(useLibraryStore.getState().scan("/m")).rejects.toBe("no folder");
        expect(useLibraryStore.getState()).toMatchObject({ status: "error", error: "no folder" });
    });

    it("keeps songs added while scanning and drops songs removed meanwhile", async () => {
        let finish!: (tracks: unknown) => void;
        onInvoke("scan_music_folder", () => new Promise(resolve => (finish = resolve)));
        const scanning = useLibraryStore.getState().scan("/m");
        const late = track({ id: "late", title: "Late", uri: "/m/late.mp3" });
        const elsewhere = track({ id: "other", title: "Other", uri: "/old/other.mp3" });
        useLibraryStore.getState().addTracks([late, elsewhere]);
        useLibraryStore.getState().removeTracks(["gone"]);
        finish([track({ id: "gone", title: "Gone" }), track({ id: "kept", title: "Kept" })]);
        await scanning;
        expect(titles()).toEqual(["Kept", "Late"]);
    });

    it("lets a song come back that was removed and re-added during a scan", async () => {
        let finish!: (tracks: unknown) => void;
        onInvoke("scan_music_folder", () => new Promise(resolve => (finish = resolve)));
        const scanning = useLibraryStore.getState().scan("/m");
        const song = track({ id: "s", title: "S", uri: "/m/s.mp3" });
        useLibraryStore.getState().removeTracks(["s"]);
        useLibraryStore.getState().addTracks([song]);
        finish([song]);
        await scanning;
        expect(titles()).toEqual(["S"]);
    });
});

describe("addTracks and removeTracks", () => {
    it("merges by id in title order", () => {
        const store = useLibraryStore.getState();
        store.addTracks([]);
        store.addTracks([track({ id: "b", title: "beta" }), track({ id: "a", title: "Alpha" })]);
        store.addTracks([track({ id: "b", title: "Beta2" }), track({ id: "c", title: "alpha" })]);
        expect(titles()).toEqual(["Alpha", "alpha", "Beta2"]);
        store.removeTracks([]);
        store.removeTracks(["a"]);
        expect(titles()).toEqual(["alpha", "Beta2"]);
        expect(useLibraryStore.getState().byId.has("a")).toBe(false);
    });
});

describe("refresh", () => {
    it("empties the library without a folder", async () => {
        useLibraryStore.setState({ tracks: [track()] });
        await expect(useLibraryStore.getState().refresh()).resolves.toEqual([]);
        expect(useLibraryStore.getState()).toMatchObject({ tracks: [], status: "idle", source: "local" });
    });

    it("scans the saved folder, or the last one", async () => {
        onInvoke("scan_music_folder", []);
        mergeSettings({ musicFolder: "/saved" });
        await useLibraryStore.getState().refresh();
        mergeSettings({ musicFolder: null });
        useLibraryStore.setState({ musicFolder: "/last" });
        await useLibraryStore.getState().refresh();
        expect(invokeCalls("scan_music_folder")).toEqual([{ path: "/saved" }, { path: "/last" }]);
    });

    it("loads the server's songs plus local-only ones and saves a copy", async () => {
        mergeSettings({ server: connection, musicFolder: "/m" });
        library.mockResolvedValue({ tracks: [{ id: "a", title: "A", uri: "x/a.ogg", sourceId: "server" }] });
        onInvoke("scan_music_folder", [track({ id: "a", title: "A", uri: "/m/a.ogg" }), track({ id: "b", title: "B", uri: "/m/b.mp3" })]);
        onInvoke("server_library_save", null);
        onInvoke("server_set_local_files", null);
        const tracks = await useLibraryStore.getState().refresh();
        expect(tracks.map(t => t.uri)).toEqual(["musicserver:a.ogg", "/m/b.mp3"]);
        expect(useLibraryStore.getState()).toMatchObject({ source: "server", status: "ready", offline: false });
        expect(isServerLibrary()).toBe(true);
        expect(invokeCalls("server_set_local_files")).toEqual([{ files: { a: "/m/a.ogg" } }]);
        expect(JSON.parse(invokeCalls("server_library_save")[0]!.contents as string)[0].uri).toBe("musicserver:a.ogg");
    });

    it("falls back to the saved copy when the server can't be reached", async () => {
        mergeSettings({ server: connection });
        library.mockRejectedValue(new ApiError("network", "down"));
        onInvoke("server_library_load", JSON.stringify([track({ id: "saved", title: "Saved" })]));
        onInvoke("server_set_local_files", null);
        await useLibraryStore.getState().refresh();
        expect(titles()).toEqual(["Saved"]);
        expect(useLibraryStore.getState().offline).toBe(true);

        onInvoke("server_library_load", null);
        await useLibraryStore.getState().refresh();
        expect(titles()).toEqual([]);
    });

    it("logs a failure to save the offline copy and ignores a failing local scan", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        mergeSettings({ server: connection, musicFolder: "/m" });
        library.mockResolvedValue({ tracks: [] });
        onInvoke("scan_music_folder", () => Promise.reject("unplugged"));
        onInvoke("server_library_save", () => Promise.reject("disk"));
        onInvoke("server_set_local_files", () => Promise.reject("x"));
        await expect(useLibraryStore.getState().refresh()).resolves.toEqual([]);
        await flush();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("disk"));
        error.mockRestore();
    });

    it("reports other server errors", async () => {
        mergeSettings({ server: connection });
        library.mockRejectedValue(new ApiError("unauthorized", "no"));
        onInvoke("server_set_local_files", null);
        await expect(useLibraryStore.getState().refresh()).rejects.toMatchObject({ kind: "unauthorized" });
        expect(useLibraryStore.getState()).toMatchObject({ status: "error", source: "server", error: expect.stringContaining("described") });
    });
});

describe("refreshQuietly", () => {
    it("does nothing in local mode or mid-scan", async () => {
        await useLibraryStore.getState().refreshQuietly();
        useLibraryStore.setState({ source: "server", status: "scanning" });
        await useLibraryStore.getState().refreshQuietly();
        expect(library).not.toHaveBeenCalled();
    });

    it("reloads the server's songs without a loading state", async () => {
        mergeSettings({ server: connection });
        useLibraryStore.setState({ source: "server", status: "ready", error: "old" });
        library.mockResolvedValue({ tracks: [{ id: "a", title: "A", uri: "a.mp3", sourceId: "server" }] });
        onInvoke("server_library_save", null);
        onInvoke("server_set_local_files", null);
        await useLibraryStore.getState().refreshQuietly();
        expect(useLibraryStore.getState()).toMatchObject({ status: "ready", error: null });
        expect(titles()).toEqual(["A"]);
    });

    it("drops the result if the library left server mode meanwhile", async () => {
        mergeSettings({ server: connection });
        useLibraryStore.setState({ source: "server", status: "ready" });
        library.mockImplementation(async () => {
            useLibraryStore.setState({ source: "local" });
            return { tracks: [{ id: "a", title: "A", uri: "a.mp3", sourceId: "server" }] };
        });
        onInvoke("server_library_save", null);
        onInvoke("server_set_local_files", null);
        await useLibraryStore.getState().refreshQuietly();
        expect(titles()).toEqual([]);
    });

    it("logs a failure", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        mergeSettings({ server: connection });
        useLibraryStore.setState({ source: "server", status: "ready" });
        library.mockRejectedValue(new ApiError("internal", "boom"));
        onInvoke("server_set_local_files", null);
        await useLibraryStore.getState().refreshQuietly();
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it("returns nothing when the server setting is gone", async () => {
        useLibraryStore.setState({ source: "server", status: "ready" });
        onInvoke("server_set_local_files", null);
        await useLibraryStore.getState().refreshQuietly();
        expect(library).not.toHaveBeenCalled();
        expect(titles()).toEqual([]);
    });
});

describe("selectMusicFolder", () => {
    it("scans the picked folder and remembers it", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        dialogOpen.mockResolvedValue("/picked");
        onInvoke("scan_music_folder", [track()]);
        await useLibraryStore.getState().selectMusicFolder();
        expect(JSON.parse(localStorage.getItem("music-player-settings")!).musicFolder).toBe("/picked");
        log.mockRestore();
    });

    it("does nothing when cancelled or given several folders", async () => {
        dialogOpen.mockResolvedValueOnce(null).mockResolvedValueOnce(["/a", "/b"]);
        await useLibraryStore.getState().selectMusicFolder();
        await useLibraryStore.getState().selectMusicFolder();
        expect(invokeCalls("scan_music_folder")).toEqual([]);
    });

    it("logs a failed scan", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        dialogOpen.mockResolvedValue("/picked");
        onInvoke("scan_music_folder", () => Promise.reject("bad"));
        await useLibraryStore.getState().selectMusicFolder();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("bad"));
        error.mockRestore();
    });
});
