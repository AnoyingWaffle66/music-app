import type { Track } from "@music/shared-types";

const mockClient = {
    library: jest.fn(async () => ({ tracks: [] as Track[] })),
    deletedSongs: jest.fn(async () => [] as Track[]),
};
const mockSession = { status: { kind: "online" } as { kind: string } };
const mockSignOut = jest.fn(async () => {});
jest.mock("./session", () => ({
    serverClient: jest.fn(async () => mockClient),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    signOut: () => mockSignOut(),
    useSession: { getState: () => mockSession },
}));
/** The folder the user confirms (folder.test.ts tests the asking). */
const mockConfirm = jest.fn(async (): Promise<string> => "/storage/Music");
jest.mock("../library/folder", () => ({
    ...jest.requireActual("../library/folder"),
    confirmMusicFolder: () => mockConfirm(),
}));
const mockForgetStatus = jest.fn();
jest.mock("./library-status", () => ({ forgetLibraryStatus: () => mockForgetStatus() }));
const mockEventsStop = jest.fn();
jest.mock("./events", () => ({ events: { stop: () => mockEventsStop() } }));
const mockPlayerReset = jest.fn();
jest.mock("../playback/controller", () => ({ player: { reset: () => mockPlayerReset() } }));
/** Songs the phone has a copy of, by id. */
const mockOnPhone = new Map<string, string>();
const mockRemoveAllSongs = jest.fn();
jest.mock("../playback/song-cache", () => ({
    localSong: (track: { id: string }) => mockOnPhone.get(track.id) ?? null,
    removeAllSongs: () => mockRemoveAllSongs(),
}));
const mockCollections = { switchCollections: jest.fn(), userLibraryFile: "USER_FILE" };
jest.mock("../library/collections-store", () => ({
    LOCAL_USER_ID: "local",
    switchCollections: () => mockCollections.switchCollections(),
    userLibraryFile: "USER_FILE",
}));
const mockLibrary = { forgetLibrary: jest.fn(), refreshLibrary: jest.fn(async () => {}) };
jest.mock("../library/library-store", () => ({
    forgetLibrary: () => mockLibrary.forgetLibrary(),
    refreshLibrary: () => mockLibrary.refreshLibrary(),
}));
const mockForgetImports = jest.fn();
jest.mock("../spotify/import-store", () => ({ forgetImports: () => mockForgetImports() }));
const mockForgetDeleted = jest.fn();
jest.mock("../library/deleted-songs", () => ({ forgetDeletedSongs: () => mockForgetDeleted() }));
const mockSync = { clearOutbox: jest.fn(), forgetCollectionsCopied: jest.fn(), copyCollectionsBack: jest.fn(async (..._args: unknown[]) => {}) };
jest.mock("@music/sync", () => ({
    ...jest.requireActual("@music/sync"),
    clearOutbox: (id: string) => mockSync.clearOutbox(id),
    forgetCollectionsCopied: (id: string) => mockSync.forgetCollectionsCopied(id),
    copyCollectionsBack: (...args: unknown[]) => mockSync.copyCollectionsBack(...args),
}));

import { fs } from "../../test/fake-file-system";
import { core } from "../../test/fake-native";
import { useFolder } from "../library/folder";
import { readJson, storage, writeJson } from "../platform/storage";
import { settings, updateSettings } from "../settings";
import { useDevices } from "./devices";
import { useHistory } from "./history";
import { leaveServer, resetLeaving, useLeaving } from "./leave";
import { serverClient } from "./session";

const SERVER = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv/1", serverName: "Home", deviceId: "d" };
const song = (id: string, uri = `${id}.m4a`): Track => ({ id, title: id, sourceId: "server", uri });
const leaving = () => useLeaving.getState();

beforeEach(() => {
    jest.clearAllMocks();
    mockConfirm.mockReset().mockResolvedValue("/storage/Music");
    mockOnPhone.clear();
    mockSession.status = { kind: "online" };
    mockClient.library.mockResolvedValue({ tracks: [] });
    mockClient.deletedSongs.mockResolvedValue([]);
    updateSettings({ server: SERVER, musicFolder: "/storage/Music", downloadedPlaylists: ["p"], keptSongs: ["k"] });
    useFolder.setState({ paths: new Map() });
    useLeaving.setState({ phase: "idle" }, true);
});

describe("leaving without copying back", () => {
    it("forgets everything kept for the server and goes back to the phone's own music", async () => {
        storage.setItem("music-server-collections-srv/1", "{}");
        fs.put("file:///document/library-srv_1.json", "[]");
        useDevices.setState({ devices: [{ deviceId: "x" } as never], error: "e" });
        useHistory.setState({ plays: [{} as never], status: "ready" as never, error: "e" });

        const steps: string[] = [];
        useLeaving.subscribe(s => s.phase === "working" && steps.push(s.step));
        await expect(leaveServer("leave")).resolves.toBe(true);

        expect(steps).toEqual(["Leaving the server…"]);
        expect(mockClient.library).not.toHaveBeenCalled();
        expect(mockEventsStop).toHaveBeenCalled();
        expect(mockPlayerReset).toHaveBeenCalled();
        expect(mockSignOut).toHaveBeenCalled();
        expect(mockSync.clearOutbox).toHaveBeenCalledWith("srv/1");
        expect(mockSync.forgetCollectionsCopied).toHaveBeenCalledWith("srv/1");
        expect(storage.getItem("music-server-collections-srv/1")).toBeNull();
        expect(fs.files.has("file:///document/library-srv_1.json")).toBe(false);
        expect(mockRemoveAllSongs).toHaveBeenCalled();
        expect(settings()).toMatchObject({ downloadedPlaylists: [], keptSongs: [] });
        expect(mockForgetImports).toHaveBeenCalled();
        expect(mockForgetDeleted).toHaveBeenCalled();
        expect(useDevices.getState()).toMatchObject({ devices: [], error: null });
        expect(useHistory.getState()).toMatchObject({ plays: [], status: "idle", error: null });
        expect(mockCollections.switchCollections).toHaveBeenCalled();
        expect(mockLibrary.forgetLibrary).toHaveBeenCalled();
        expect(mockForgetStatus).toHaveBeenCalled();
        expect(mockLibrary.refreshLibrary).toHaveBeenCalled();
        expect(leaving().phase).toBe("idle");
    });

    it("works offline, and without a saved library", async () => {
        mockSession.status = { kind: "offline" };
        await expect(leaveServer("leave")).resolves.toBe(true);
    });

    it("carries on when the saved library can't be removed", async () => {
        fs.put("file:///document/library-srv_1.json", "[]");
        const { File } = require("expo-file-system");
        jest.spyOn(File.prototype, "delete").mockImplementationOnce(() => {
            throw new Error("busy");
        });
        await expect(leaveServer("leave")).resolves.toBe(true);
        expect(mockLibrary.refreshLibrary).toHaveBeenCalled();
    });

    it("does nothing without a server", async () => {
        updateSettings({ server: null });
        await expect(leaveServer("leave")).resolves.toBe(false);
        expect(mockSignOut).not.toHaveBeenCalled();
    });

    it("reports a failure, and can be reset", async () => {
        mockSignOut.mockRejectedValueOnce(new Error("stuck"));
        await expect(leaveServer("leave")).resolves.toBe(false);
        expect(leaving()).toMatchObject({ phase: "error", message: "stuck" });
        resetLeaving();
        expect(leaving().phase).toBe("idle");
    });
});

describe("copying back first", () => {
    it("needs the connection", async () => {
        mockSession.status = { kind: "offline" };
        await expect(leaveServer("copyBack")).resolves.toBe(false);
        expect(leaving()).toMatchObject({ phase: "error", message: expect.stringContaining("Connect to the server first") });
        expect(mockSignOut).not.toHaveBeenCalled();
    });

    it("saves the songs the phone has into the music folder, in the server's layout", async () => {
        mockClient.library.mockResolvedValue({
            tracks: [
                song("a", "Artist/Album/a.m4a"),
                song("b", "b.m4a"),
                song("notHere", "n.m4a"),
                song("inFolder", "f.m4a"),
                song("unsafe", "../escape.m4a"),
                song("exists", "Artist/e.m4a"),
            ],
        });
        ["a", "b", "inFolder", "unsafe", "exists"].forEach(id => mockOnPhone.set(id, `file:///cache/${id}.m4a`));
        ["a", "b", "unsafe", "exists"].forEach(id => fs.put(`file:///cache/${id}.m4a`, `audio ${id}`));
        useFolder.setState({ paths: new Map([["inFolder", "/storage/Music/f.m4a"]]) });
        fs.put("file:///storage/Music/Artist/e.m4a", "already there");

        const progress: unknown[] = [];
        useLeaving.subscribe(s => s.phase === "working" && s.progress && progress.push(s.progress));
        await expect(leaveServer("copyBack")).resolves.toBe(true);

        expect(fs.files.get("file:///storage/Music/Artist/Album/a.m4a")?.content).toBe("audio a");
        expect(fs.files.get("file:///storage/Music/b.m4a")?.content).toBe("audio b");
        expect(fs.files.get("file:///storage/Music/Artist/e.m4a")?.content).toBe("already there");
        expect([...fs.files.keys()].some(uri => uri.includes("escape"))).toBe(false);
        expect(core.native.scanFiles).toHaveBeenCalledWith(["/storage/Music/Artist/Album/a.m4a", "/storage/Music/b.m4a"]);
        expect(progress[0]).toEqual({ done: 0, total: 4 });
        expect(mockSync.copyCollectionsBack).toHaveBeenCalledWith(mockClient, "USER_FILE", "local");
        expect(mockSignOut).toHaveBeenCalled();
    });

    it("saves into the folder the user confirms", async () => {
        mockConfirm.mockResolvedValue("/storage/emulated/0/Music");
        mockClient.library.mockResolvedValue({ tracks: [song("a")] });
        mockOnPhone.set("a", "file:///cache/a.m4a");
        fs.put("file:///cache/a.m4a", "audio");
        await leaveServer("copyBack");
        expect(fs.files.has("file:///storage/emulated/0/Music/a.m4a")).toBe(true);
    });

    it("doesn't scan when nothing was copied", async () => {
        await leaveServer("copyBack");
        expect(core.native.scanFiles).not.toHaveBeenCalled();
    });

    it("stops before leaving without a folder to save in", async () => {
        mockConfirm.mockRejectedValueOnce(new Error("No folder was chosen for your songs, so nothing was saved."));
        await expect(leaveServer("copyBack")).resolves.toBe(false);
        expect(leaving()).toMatchObject({ phase: "error", message: "No folder was chosen for your songs, so nothing was saved." });
        expect(mockSignOut).not.toHaveBeenCalled();
    });

    it("adds the server's deleted songs to the phone's list, under the music folder", async () => {
        writeJson("music-deleted-songs", [{ ...song("old"), sourceId: "local", uri: "/storage/Music/old.m4a", inTrash: true }]);
        mockClient.deletedSongs.mockResolvedValue([song("old"), song("new", "Album/new.m4a"), song("bad", "/abs.m4a")]);
        await leaveServer("copyBack");
        expect(readJson("music-deleted-songs", [])).toEqual([
            { ...song("old"), sourceId: "local", uri: "/storage/Music/old.m4a", inTrash: true },
            { ...song("new"), sourceId: "local", uri: "/storage/Music/Album/new.m4a", inTrash: false },
        ]);
    });

    it("stops before leaving when copying fails", async () => {
        (serverClient as jest.Mock).mockRejectedValueOnce(new Error("Not connected"));
        await expect(leaveServer("copyBack")).resolves.toBe(false);
        expect(leaving()).toMatchObject({ phase: "error", message: "Not connected" });
        expect(mockSignOut).not.toHaveBeenCalled();
    });
});
