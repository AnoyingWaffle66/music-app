import type { Track } from "@music/shared-types";

const mockSession = {
    client: { library: jest.fn(async () => ({ tracks: [] as Track[] })) },
};
jest.mock("../server/session", () => ({
    serverClient: jest.fn(async () => mockSession.client),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
const mockPeer = { on: false };
jest.mock("../peer/peer-session", () => ({ isPeerMode: () => mockPeer.on }));
const mockDropReturned = jest.fn();
jest.mock("./deleted-songs", () => ({ dropReturnedSongs: (ids: Set<string>) => mockDropReturned(ids) }));

const song = (id: string, uri = `/music/${id}.m4a`): Track => ({ id, title: id, sourceId: "s", uri });
const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv/1", serverName: "Home", deviceId: "d" };
const SAVED = "file:///document/library-srv_1.json";
const PEER_COPY = "file:///document/library-peer.json";

// A fresh module graph each test: the store keeps the last scans in module variables.
let lib: typeof import("./library-store");
let fs: typeof import("../../test/fake-file-system").fs;
let core: typeof import("../../test/fake-native").core;
let updateSettings: typeof import("../settings").updateSettings;
let useFolder: typeof import("./folder").useFolder;
let ApiError: typeof import("@music/api-client").ApiError;

function load(settings: Record<string, unknown> = {}) {
    jest.resetModules();
    fs = require("../../test/fake-file-system").fs;
    core = require("../../test/fake-native").core;
    fs.reset();
    core.reset();
    updateSettings = require("../settings").updateSettings;
    updateSettings({ server: null, peer: false, musicFolder: "/storage/Music", ...settings });
    useFolder = require("./folder").useFolder;
    ApiError = require("@music/api-client").ApiError;
    lib = require("./library-store");
}

const ids = () => lib.useLibrary.getState().tracks.map(t => t.id);
const scanReturns = (tracks: Track[]) => core.handle("scanMusicFolder", () => tracks);

beforeEach(() => {
    mockPeer.on = false;
    mockDropReturned.mockClear();
    mockSession.client.library = jest.fn(async () => ({ tracks: [] as Track[] }));
    jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("without a server", () => {
    it("is the music folder", async () => {
        load();
        scanReturns([song("a"), song("b")]);
        expect(lib.useLibrary.getState()).toMatchObject({ status: "idle", source: "folder" });
        const loading = lib.refreshLibrary();
        expect(lib.useLibrary.getState().status).toBe("loading");
        // A second refresh shares the first.
        expect(lib.refreshLibrary()).toBe(loading);
        await loading;
        expect(lib.useLibrary.getState()).toMatchObject({ status: "ready", offline: false, error: null });
        expect(ids()).toEqual(["a", "b"]);
        expect(lib.useLibrary.getState().byId.get("a")?.id).toBe("a");
        expect(mockDropReturned).toHaveBeenCalledWith(new Set(["a", "b"]));
        expect(useFolder.getState().paths.get("a")).toBe("/music/a.m4a");
        // Rescanning without a server is a refresh.
        scanReturns([song("c")]);
        await lib.rescanFolder();
        expect(ids()).toEqual(["c"]);
    });

    it("shows why the folder couldn't be read", async () => {
        load();
        core.handle("scanMusicFolder", () => {
            throw new Error("No permission");
        });
        await lib.refreshLibrary();
        expect(lib.useLibrary.getState()).toMatchObject({ status: "error", error: "No permission" });
    });

    it("scans again once a load already running is done", async () => {
        load();
        let finishFirst!: (tracks: Track[]) => void;
        core.handle("scanMusicFolder", () => new Promise<Track[]>(resolve => (finishFirst = resolve)));
        const first = lib.refreshLibrary();
        const now = lib.scanFolderNow();
        for (let i = 0; i < 20 && !finishFirst; i++) await Promise.resolve();
        // The folder was chosen while the first scan ran: the second sees its songs.
        scanReturns([song("a"), song("b")]);
        finishFirst([song("a")]);
        await first;
        await now;
        expect(ids()).toEqual(["a", "b"]);
    });

    it("is empty without a folder", async () => {
        load({ musicFolder: null });
        await lib.refreshLibrary();
        expect(lib.useLibrary.getState()).toMatchObject({ status: "ready", tracks: [] });
    });
});

describe("with a server", () => {
    it("shows the server's songs with the folder's that it lacks, and saves a copy", async () => {
        load({ server });
        expect(lib.useLibrary.getState().source).toBe("server");
        scanReturns([song("a", "/storage/Music/a.m4a"), song("local", "/storage/Music/local.m4a")]);
        mockSession.client.library.mockResolvedValue({ tracks: [song("a", "srv:a"), song("b", "srv:b")] });
        await lib.refreshLibrary();
        expect(ids()).toEqual(["a", "b", "local"]);
        expect(lib.useLibrary.getState()).toMatchObject({ source: "server", offline: false });
        expect(JSON.parse(fs.files.get(SAVED)!.content).map((t: Track) => t.id)).toEqual(["a", "b"]);

        // A rescan keeps the server's songs.
        scanReturns([song("new", "/storage/Music/new.m4a")]);
        await lib.rescanFolder();
        expect(ids()).toEqual(["a", "b", "new"]);
    });

    it("still shows the server's songs when the folder can't be scanned or saved to", async () => {
        load({ server });
        core.handle("scanMusicFolder", () => {
            throw new Error("denied");
        });
        mockSession.client.library.mockResolvedValue({ tracks: [song("a")] });
        jest.spyOn(require("../../test/fake-file-system").FakeFile.prototype, "write").mockImplementation(() => {
            throw new Error("disk full");
        });
        await lib.refreshLibrary();
        expect(ids()).toEqual(["a"]);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Couldn't scan the music folder"));
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Couldn't save the library for offline use"));
    });

    it("doesn't rescan into a library that isn't shown yet", async () => {
        load({ server });
        scanReturns([song("x")]);
        await lib.rescanFolder();
        expect(lib.useLibrary.getState().status).toBe("idle");
    });

    it("shows the saved copy while offline", async () => {
        load({ server });
        fs.put(SAVED, JSON.stringify([song("saved")]));
        scanReturns([]);
        mockSession.client.library.mockRejectedValue(new ApiError("network", "Can't reach the server"));
        await lib.refreshLibrary();
        expect(ids()).toEqual(["saved"]);
        expect(lib.useLibrary.getState()).toMatchObject({ status: "ready", offline: true, error: "Can't reach the server" });
    });

    it("is an error offline without a saved copy, or for other failures", async () => {
        load({ server });
        scanReturns([]);
        mockSession.client.library.mockRejectedValue(new ApiError("network", "down"));
        await lib.refreshLibrary();
        expect(lib.useLibrary.getState()).toMatchObject({ status: "error", offline: true });
        mockSession.client.library.mockRejectedValue(new ApiError("unauthorized", "Signed out"));
        await lib.refreshLibrary();
        expect(lib.useLibrary.getState()).toMatchObject({ status: "error", error: "Signed out" });
    });

    it("shows the saved copy at start, only when nothing is shown and it's readable", () => {
        load();
        lib.loadSavedLibrary();
        expect(ids()).toEqual([]);
        load({ server });
        fs.put(SAVED, "{broken");
        lib.loadSavedLibrary();
        expect(ids()).toEqual([]);
        fs.put(SAVED, JSON.stringify([song("s")]));
        lib.loadSavedLibrary();
        expect(ids()).toEqual(["s"]);
        expect(lib.useLibrary.getState().offline).toBe(true);
        fs.put(SAVED, JSON.stringify([song("other")]));
        lib.loadSavedLibrary();
        expect(ids()).toEqual(["s"]);
    });

    it("forgets the server's songs when it's left", async () => {
        load({ server });
        scanReturns([]);
        mockSession.client.library.mockResolvedValue({ tracks: [song("a")] });
        await lib.refreshLibrary();
        updateSettings({ server: null });
        lib.forgetLibrary();
        expect(lib.useLibrary.getState()).toMatchObject({ tracks: [], status: "idle", source: "folder" });
        updateSettings({ server });
        lib.forgetLibrary();
        expect(lib.useLibrary.getState().source).toBe("server");
    });
});

describe("syncing with devices directly", () => {
    beforeEach(() => {
        mockPeer.on = true;
    });

    it("shares the folder's songs and shows the other devices' too", async () => {
        load({ peer: true });
        scanReturns([song("a")]);
        core.handle("peerSetSongs", () => null);
        core.handle("peerRemoteSongs", () => [song("a"), song("theirs")]);
        await lib.refreshLibrary();
        expect(core.callsOf("peerSetSongs")).toEqual([{ root: "/storage/Music", tracks: [song("a")] }]);
        expect(ids()).toEqual(["a", "theirs"]);
        expect(JSON.parse(fs.files.get(PEER_COPY)!.content)).toHaveLength(2);
    });

    it("uses the saved list while no device answers, and skips sharing until the node is up", async () => {
        load({ peer: true, musicFolder: null });
        fs.put(PEER_COPY, JSON.stringify([song("saved")]));
        await lib.refreshLibrary();
        expect(ids()).toEqual(["saved"]);
        expect(core.callsOf("peerSetSongs")).toEqual([]);
    });

    it("keeps the last list when the devices list nothing", async () => {
        load({ peer: true });
        scanReturns([]);
        core.handle("peerSetSongs", () => {
            throw new Error("node down");
        });
        core.handle("peerRemoteSongs", () => [song("x")]);
        await lib.refreshLibrary();
        core.handle("peerRemoteSongs", () => []);
        await lib.loadPeerSongs();
        expect(ids()).toEqual(["x"]);
    });

    it("ignores a broken saved list", async () => {
        load({ peer: true });
        scanReturns([]);
        fs.put(PEER_COPY, "{nope");
        await lib.refreshLibrary();
        expect(ids()).toEqual([]);
    });

    it("shows the others' songs again after the node starts, and forgets them when sync stops", async () => {
        load({ peer: true });
        scanReturns([song("a")]);
        await lib.refreshLibrary();
        core.handle("peerRemoteSongs", () => [song("b")]);
        await lib.syncPeerSongs();
        expect(ids()).toEqual(["a", "b"]);
        lib.forgetPeerSongs();
        expect(ids()).toEqual(["a"]);
        expect(fs.files.has(PEER_COPY)).toBe(false);
        lib.forgetPeerSongs();
    });

    it("does nothing peer-related while not syncing", async () => {
        load();
        mockPeer.on = false;
        scanReturns([song("a")]);
        await lib.refreshLibrary();
        await lib.syncPeerSongs();
        await lib.loadPeerSongs();
        expect(core.callsOf("peerRemoteSongs")).toEqual([]);
        expect(ids()).toEqual(["a"]);
    });

    it("doesn't redraw a library that isn't shown, or one from a server", async () => {
        load({ peer: true });
        core.handle("peerRemoteSongs", () => [song("b")]);
        await lib.loadPeerSongs();
        await lib.syncPeerSongs();
        lib.forgetPeerSongs();
        expect(lib.useLibrary.getState().status).toBe("idle");
    });
});
