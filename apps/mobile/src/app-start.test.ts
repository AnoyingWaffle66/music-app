// app-start.ts only wires modules together: each is a stand-in recording its calls.
const mock = {
    calls: [] as string[],
    hasServer: false,
    peer: false,
    peerOnline: (status: unknown) => !!(status as { online?: boolean } | null)?.online,
    peerChanged: null as null | (() => void),
    peerFiles: null as null | ((payload: unknown) => void),
    connected: null as null | (() => void),
    reportOptions: null as null | { enabled: () => boolean; client: unknown },
    stops: [] as string[],
};
function mockRecord(name: string, result: unknown = Promise.resolve()) {
    return () => {
        mock.calls.push(name);
        return result;
    };
}
function mockStop(name: string) {
    return () => mock.stops.push(name);
}

jest.mock("./platform/storage", () => ({}));
jest.mock("@music/sync", () => ({
    reportPlayback: (_player: unknown, options: typeof mock.reportOptions) => {
        mock.reportOptions = options;
        return mockStop("reporting");
    },
}));
jest.mock("./library/collections-store", () => ({ loadCollections: mockRecord("loadCollections") }));
jest.mock("./library/deleted-songs", () => ({
    loadDeletedSongs: mockRecord("loadDeletedSongs"),
    trashSongsDeletedElsewhere: mockRecord("trashSongsDeletedElsewhere"),
}));
jest.mock("./library/library-store", () => {
    const { create } = jest.requireActual("zustand");
    return {
        forgetPeerSongs: mockRecord("forgetPeerSongs", undefined),
        loadPeerSongs: mockRecord("loadPeerSongs"),
        loadSavedLibrary: mockRecord("loadSavedLibrary", undefined),
        refreshLibrary: mockRecord("refreshLibrary"),
        rescanFolder: mockRecord("rescanFolder"),
        syncPeerSongs: mockRecord("syncPeerSongs"),
        useLibrary: create(() => ({ byId: new Map() })),
    };
});
jest.mock("./offline/downloads", () => ({ syncDownloads: mockRecord("syncDownloads") }));
jest.mock("./online/download-pause", () => ({ applySavedDownloadPause: mockRecord("applySavedDownloadPause") }));
jest.mock("./online/local-online", () => ({ startOnline: mockRecord("startOnline", undefined) }));
jest.mock("./playback/controller", () => ({
    player: {
        restore: (byId: Map<string, unknown>) => mock.calls.push(`restore:${byId.size}`),
        save: () => mock.calls.push("save"),
    },
}));
jest.mock("./playback/equalizer", () => ({
    startEqualizer: () => {
        mock.calls.push("startEqualizer");
        return mockStop("equalizer");
    },
}));
jest.mock("./server/events", () => ({
    events: { restart: mockRecord("events.restart", undefined), stop: mockRecord("events.stop", undefined) },
}));
jest.mock("./server/session", () => {
    const { create } = jest.requireActual("zustand");
    return {
        hasServer: () => mock.hasServer,
        onConnected: (listener: () => void) => {
            mock.connected = listener;
            return mockStop("connected");
        },
        serverClient: "CLIENT",
        startSession: () => {
            mock.calls.push("startSession");
            return mockStop("session");
        },
        useSession: create(() => ({ url: null })),
    };
});
jest.mock("./server/sync", () => ({ runSync: mockRecord("runSync") }));
jest.mock("./spotify/import-store", () => ({ resumeImports: mockRecord("resumeImports", undefined) }));
jest.mock("./peer/peer-session", () => {
    const { create } = jest.requireActual("zustand");
    return {
        isPeerMode: () => mock.peer,
        onPeerFiles: (listener: (payload: unknown) => void) => {
            mock.peerFiles = listener;
            return mockStop("peerFiles");
        },
        onPeerLibraryChanged: (listener: () => void) => {
            mock.peerChanged = listener;
            return mockStop("peer");
        },
        peerOnline: (status: unknown) => mock.peerOnline(status),
        resumePeerSync: mockRecord("resumePeerSync", undefined),
        usePeerSession: create(() => ({ status: null })),
    };
});

import { useLibrary } from "./library/library-store";
import { usePeerSession } from "./peer/peer-session";
import { useSession } from "./server/session";
import { startApp } from "./app-start";

const setStore = (store: unknown, state: unknown) => (store as { setState: (s: unknown) => void }).setState(state);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    mock.calls = [];
    mock.stops = [];
    mock.hasServer = false;
    mock.peer = false;
    setStore(useLibrary, { byId: new Map() });
    setStore(useSession, { url: null });
    setStore(usePeerSession, { status: null });
});

// First: a start whose library never loads leaves its restore listener behind
// (the bug at the end of this file), which would restore again in later tests.
it("restores the queue once the library has songs", () => {
    const stop = startApp();
    expect(mock.calls.some(c => c.startsWith("restore"))).toBe(false);
    setStore(useLibrary, { byId: new Map() });
    setStore(useLibrary, { byId: new Map([["a", {}]]) });
    setStore(useLibrary, { byId: new Map([["a", {}], ["b", {}]]) });
    expect(mock.calls.filter(c => c.startsWith("restore"))).toEqual(["restore:1"]);
    stop();
});


it("restores at once when the saved library is already there", () => {
    setStore(useLibrary, { byId: new Map([["a", {}]]) });
    const stop = startApp();
    expect(mock.calls).toContain("restore:1");
    stop();
});


it("starts the phone's own library without a server", async () => {
    const stop = startApp();
    await flush();
    expect(mock.calls).toEqual(
        expect.arrayContaining([
            "loadSavedLibrary",
            "loadCollections",
            "startOnline",
            "applySavedDownloadPause",
            "startEqualizer",
            "resumeImports",
            "resumePeerSync",
            "refreshLibrary",
            "startSession",
        ]),
    );
    expect(mock.calls).not.toContain("rescanFolder");
    expect(mock.reportOptions!.enabled()).toBe(false);
    expect(mock.reportOptions!.client).toBe("CLIENT");
    stop();
});

it("with a server, shows the folder's songs before connecting", () => {
    mock.hasServer = true;
    const stop = startApp();
    expect(mock.calls).toContain("rescanFolder");
    expect(mock.calls).not.toContain("refreshLibrary");
    expect(mock.reportOptions!.enabled()).toBe(true);
    stop();
});

it("restarts events and syncs on every connection, and stops events when the tunnel goes", () => {
    const stop = startApp();
    mock.calls = [];
    mock.connected!();
    expect(mock.calls).toEqual(["events.restart", "runSync"]);

    mock.calls = [];
    setStore(useSession, { url: "http://127.0.0.1:1" });
    setStore(useSession, { url: "http://127.0.0.1:1" });
    expect(mock.calls).toEqual([]);
    setStore(useSession, { url: null });
    expect(mock.calls).toEqual(["events.stop"]);
    stop();
});

it("follows peer sync: library changes, songs arriving, a device coming online", async () => {
    const stop = startApp();
    mock.calls = [];
    mock.peer = true;
    mock.peerChanged!();
    await flush();
    expect(mock.calls).toEqual(
        expect.arrayContaining(["syncPeerSongs", "trashSongsDeletedElsewhere", "loadDeletedSongs", "loadCollections", "syncDownloads"]),
    );

    mock.calls = [];
    mock.peer = false;
    mock.peerChanged!();
    await flush();
    expect(mock.calls).toContain("forgetPeerSongs");
    expect(mock.calls).not.toContain("syncPeerSongs");

    mock.calls = [];
    mock.peerFiles!({ kind: "received" });
    expect(mock.calls).toEqual([]);
    mock.peerFiles!({ kind: "inventory" });
    await flush();
    expect(mock.calls).toEqual(["loadPeerSongs", "syncDownloads"]);

    mock.calls = [];
    setStore(usePeerSession, { status: { online: true } });
    setStore(usePeerSession, { status: { online: true } });
    expect(mock.calls).toEqual(["syncDownloads"]);
    stop();
});

it("stops everything and saves the queue", () => {
    const stop = startApp();
    mock.calls = [];
    stop();
    expect(mock.stops.sort()).toEqual(["connected", "equalizer", "peer", "peerFiles", "reporting", "session"]);
    expect(mock.calls).toEqual(["events.stop", "save"]);
    // The store subscriptions are gone too.
    mock.calls = [];
    setStore(useSession, { url: "x" });
    setStore(useSession, { url: null });
    setStore(usePeerSession, { status: { online: true } });
    expect(mock.calls).toEqual([]);
});

// Known bug (docs/test-findings.md). Last, as it leaves the listener behind.
it.failing("stops waiting to restore the queue when stopped", () => {
    const stop = startApp();
    stop();
    setStore(useLibrary, { byId: new Map([["a", {}]]) });
    expect(mock.calls.filter(c => c.startsWith("restore"))).toEqual([]);
});
