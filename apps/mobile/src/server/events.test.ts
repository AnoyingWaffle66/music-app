// events.ts wires server events to the rest of the app; everything it calls is a stand-in here.
const mock = {
    options: null as null | Record<string, (...args: never[]) => unknown>,
    stop: jest.fn(),
    deviceId: "me" as string | null,
    calls: [] as [string, ...unknown[]][],
    settings: { server: { serverId: "srv" } as { serverId: string } | null },
    session: { url: "http://127.0.0.1:1" as string | null },
    hasServer: true,
    deletedLoaded: false,
    importsLoaded: false,
};
/** A stand-in that records its calls and resolves. */
function mockFn(name: string) {
    return (...args: unknown[]) => {
        mock.calls.push([name, ...args]);
        return Promise.resolve();
    };
}
jest.mock("@music/sync", () => ({
    ServerEvents: class {
        constructor(options: never) {
            mock.options = options;
        }
        get deviceId() {
            return mock.deviceId;
        }
        stop() {
            mock.stop();
        }
    },
}));
jest.mock("../../modules/music-ssh", () => ({ isConnected: () => mock.hasServer }));
jest.mock("../library/collections-store", () => ({ loadCollections: mockFn("loadCollections") }));
jest.mock("../library/deleted-songs", () => ({
    loadDeletedSongs: mockFn("loadDeletedSongs"),
    useDeletedSongs: { getState: () => ({ loaded: mock.deletedLoaded }) },
}));
jest.mock("../library/library-store", () => ({ refreshLibrary: mockFn("refreshLibrary") }));
jest.mock("../offline/downloads", () => ({ syncDownloads: mockFn("syncDownloads") }));
jest.mock("../spotify/import-store", () => ({
    applyImportEvent: mockFn("applyImportEvent"),
    loadImports: mockFn("loadImports"),
    useImports: { getState: () => ({ loaded: mock.importsLoaded }) },
}));
jest.mock("../online/download-pause", () => ({
    applyServerDownloadPause: mockFn("applyServerDownloadPause"),
    loadServerDownloadPause: mockFn("loadServerDownloadPause"),
}));
jest.mock("../online/download-store", () => ({
    applyDownloadUpdate: mockFn("applyDownloadUpdate"),
    applyRedownloadDone: mockFn("applyRedownloadDone"),
    applyRedownloadUpdate: mockFn("applyRedownloadUpdate"),
    syncServerDownloads: mockFn("syncServerDownloads"),
}));
jest.mock("../playback/covers", () => ({ forgetCover: mockFn("forgetCover") }));
jest.mock("../playback/controller", () => ({ player: "PLAYER" }));
jest.mock("../ui/toast-store", () => ({ notify: mockFn("notify") }));
jest.mock("./devices", () => ({
    applyPlaybackEvent: mockFn("applyPlaybackEvent"),
    applyPresenceEvent: mockFn("applyPresenceEvent"),
    loadDevices: mockFn("loadDevices"),
    runRemoteCommand: mockFn("runRemoteCommand"),
}));
jest.mock("./history", () => ({ refreshHistory: mockFn("refreshHistory") }));
jest.mock("./library-status", () => ({ applyLibraryStatus: mockFn("applyLibraryStatus"), loadLibraryStatus: mockFn("loadLibraryStatus") }));
jest.mock("../settings", () => ({ settings: () => mock.settings }));
jest.mock("./leave", () => ({ forgetServerData: mockFn("forgetServerData") }));
jest.mock("./session", () => ({
    connectionLost: mockFn("connectionLost"),
    hasServer: () => mock.hasServer,
    serverClient: mockFn("serverClient"),
    useSession: { getState: () => mock.session },
}));

// After `mock` exists: an import would run first.
require("./events");

const send = (type: string, payload?: unknown) => mock.options!.onEvent({ type, payload } as never) as Promise<void>;
const names = () => mock.calls.map(call => call[0]);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    mock.calls = [];
    mock.stop.mockClear();
    mock.deviceId = "me";
    mock.settings = { server: { serverId: "srv" } };
    mock.session = { url: "http://127.0.0.1:1" };
    mock.hasServer = true;
    mock.deletedLoaded = false;
    mock.importsLoaded = false;
});
afterEach(() => jest.useRealTimers());

describe("connecting", () => {
    it("listens while connected to a server", async () => {
        expect(mock.options!.wanted()).toBe(true);
        mock.session.url = null;
        expect(mock.options!.wanted()).toBe(false);
        mock.session.url = "x";
        mock.hasServer = false;
        expect(mock.options!.wanted()).toBe(false);
        await expect(mock.options!.transportUp()).resolves.toBe(false);
    });

    it("reports the transport lost as a dropped connection", () => {
        mock.options!.onTransportLost();
        expect(mock.calls).toEqual([["connectionLost"]]);
    });
});

describe("events", () => {
    it("catches up on everything when ready or after a resync", async () => {
        jest.useFakeTimers();
        await send("ready");
        expect(names()).toEqual([
            "loadLibraryStatus",
            "loadCollections",
            "loadDevices",
            "syncServerDownloads",
            "loadServerDownloadPause",
            "refreshHistory",
            // Once the playlists are in.
            "syncDownloads",
        ]);

        // Deleted songs and imports reload only once they've been looked at.
        mock.calls = [];
        mock.deletedLoaded = true;
        mock.importsLoaded = true;
        await send("resync");
        expect(names()).toEqual(expect.arrayContaining(["loadDeletedSongs", "loadImports"]));

        // The library reloads once for both, after the burst.
        await jest.advanceTimersByTimeAsync(500);
        expect(mock.calls.filter(c => c[0] === "refreshLibrary")).toHaveLength(1);
    });

    it("reloads the library once after a burst of changes, then the downloads", async () => {
        jest.useFakeTimers();
        await send("library", { scanning: true });
        await jest.advanceTimersByTimeAsync(400);
        await send("library");
        // Each shows the server's library status at once.
        expect(mock.calls).toEqual([["applyLibraryStatus", { scanning: true }], ["applyLibraryStatus", undefined]]);
        mock.calls = [];
        await jest.advanceTimersByTimeAsync(499);
        expect(names()).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(names()).toEqual(["refreshLibrary", "syncDownloads"]);
    });

    it("reloads playlists changed by another device only", async () => {
        await send("collections", { by: "me" });
        expect(names()).toEqual([]);
        await send("collections", { by: "other" });
        await send("collections", { by: null });
        await send("collections");
        expect(names()).toEqual(Array(3).fill(["loadCollections", "syncDownloads"]).flat());
    });

    it("hands each kind of event to what it changes", async () => {
        jest.useFakeTimers();
        await send("spotifyImport", { id: "i" });
        await send("deletedSongs");
        await send("cover", { trackId: "t" });
        await send("downloadsPaused", { paused: true });
        await send("download", { id: "d" });
        await send("redownload", { id: "r" });
        await send("playback", { deviceId: "x" });
        await send("presence", { deviceId: "x", online: true });
        await send("history");
        await send("redownloadDone", { oldId: "old" });
        expect(mock.calls).toEqual([
            ["applyImportEvent", { id: "i" }],
            ["loadDeletedSongs"],
            ["forgetCover", "t"],
            ["applyServerDownloadPause", true],
            ["applyDownloadUpdate", { id: "d" }],
            ["applyRedownloadUpdate", { id: "r" }],
            ["applyPlaybackEvent", { deviceId: "x" }],
            ["applyPresenceEvent", { deviceId: "x", online: true }],
            ["refreshHistory"],
            ["applyRedownloadDone", "old"],
        ]);
        // A finished re-download changes the library too.
        await jest.advanceTimersByTimeAsync(500);
        expect(names()).toContain("refreshLibrary");
    });

    it("carries out commands meant for this phone", async () => {
        await send("command", { target: "other", command: { kind: "play" } });
        expect(names()).toEqual([]);
        await send("command", { target: "me", command: { kind: "play" } });
        expect(mock.calls).toEqual([["runRemoteCommand", "PLAYER", { kind: "play" }]]);
    });

    it("goes back to the phone's own music when the server is removed", async () => {
        await send("serverRemoved");
        expect(mock.stop).toHaveBeenCalled();
        expect(mock.calls).toEqual([
            ["forgetServerData", "srv"],
            ["notify", "The server was removed from the desktop app. This phone now plays its own music folder."],
        ]);

        mock.calls = [];
        mock.settings.server = null;
        await send("serverRemoved");
        expect(names()).toEqual(["notify"]);
    });

    it("pairs again when the server forgets the phone", async () => {
        await send("unauthorized");
        expect(mock.stop).toHaveBeenCalled();
        expect(mock.calls).toEqual([["connectionLost", "The server asked this phone to pair again."]]);
    });

    it("ignores events it doesn't know", async () => {
        await send("somethingNew");
        await flush();
        expect(names()).toEqual([]);
    });
});
