const mockSecrets = new Map<string, string>();
jest.mock("expo-secure-store", () => ({
    getItemAsync: async (key: string) => mockSecrets.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void mockSecrets.set(key, value),
}));
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));
jest.mock("../server/session", () => ({ deviceName: () => "Pixel" }));
const mockDeleted = { trashUris: {} as Record<string, string>, reset: jest.fn() };
jest.mock("../library/deleted-songs", () => ({
    peerTrashUris: () => mockDeleted.trashUris,
    resetPeerDeleted: () => mockDeleted.reset(),
}));

import type { PeerStatus } from "./peer-session";

const status = (change: Partial<PeerStatus> = {}): PeerStatus => ({
    deviceId: "me",
    deviceName: "Pixel",
    port: 4000,
    addresses: ["10.0.0.2"],
    enabled: true,
    devices: [],
    pairingCode: null,
    pairingExpiresInSecs: null,
    manualAddresses: [],
    movedToServer: null,
    ...change,
});
const peer = (id: string, online: boolean, thisDevice = false) => ({ id, name: id, thisDevice, online, lastSyncAt: null, error: null });

let session: typeof import("./peer-session");
let core: typeof import("../../test/fake-native").core;
let settings: typeof import("../settings").settings;
let updateSettings: typeof import("../settings").updateSettings;
let storage: typeof import("../platform/storage");
let appListeners: ((state: string) => void)[];

function load(saved: Partial<import("../settings").Settings> = {}, appState = "active") {
    jest.resetModules();
    core = require("../../test/fake-native").core;
    core.reset();
    ({ settings, updateSettings } = require("../settings"));
    updateSettings({ server: null, peer: false, ...saved });
    storage = require("../platform/storage");
    const { AppState } = require("react-native");
    appListeners = [];
    AppState.currentState = appState;
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, listener: (state: string) => void) => {
        appListeners.push(listener);
        return { remove: () => {} };
    }) as never);
    session = require("./peer-session");
    core.handle("peerNewIdentity", () => ({ key: "K" }));
    core.handle("peerStart", () => status());
    core.handle("peerStatus", () => status());
}

const state = () => session.usePeerSession.getState();
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const discovery = () => core.native.setPeerDiscovery.mock.calls.map(c => c[0]);

beforeEach(() => {
    mockSecrets.clear();
    mockNotify.mockClear();
    mockDeleted.trashUris = {};
    mockDeleted.reset.mockClear();
});
afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe("basics", () => {
    it("is on in peer mode", () => {
        load();
        expect(session.isPeerMode()).toBe(false);
        updateSettings({ peer: true });
        expect(session.isPeerMode()).toBe(true);
    });

    it("counts other devices that are online", () => {
        load();
        expect(session.peerOnline()).toBe(false);
        expect(session.peerOnline(status({ devices: [peer("me", true, true)] }))).toBe(false);
        expect(session.peerOnline(status({ devices: [peer("me", true, true), peer("laptop", false)] }))).toBe(false);
        expect(session.peerOnline(status({ devices: [peer("laptop", true)] }))).toBe(true);
        expect(session.peerOnline(status({ enabled: false, devices: [peer("laptop", true)] }))).toBe(false);
        session.usePeerSession.setState({ status: status({ devices: [peer("laptop", true)] }) });
        expect(session.peerOnline()).toBe(true);
    });

    it("runs the change log through music-core", async () => {
        load();
        core.handle("peerRun", ({ command }) => ({ ran: command }));
        core.handle("peerDocument", () => ({ playlists: [] }));
        await expect(session.phonePeerLibrary.run({ type: "x" } as never)).resolves.toEqual({ ran: { type: "x" } });
        await expect(session.phonePeerLibrary.document()).resolves.toEqual({ playlists: [] });
    });

    it("asks for the song proxy once, and again after a failure", async () => {
        load();
        let calls = 0;
        core.handle("peerSongProxy", () => {
            if (++calls === 1) throw "not started";
            return "http://127.0.0.1:7000/songs";
        });
        await expect(session.peerSongBase()).rejects.toBeDefined();
        await expect(session.peerSongBase()).resolves.toBe("http://127.0.0.1:7000/songs");
        await session.peerSongBase();
        expect(calls).toBe(2);
    });
});

describe("the node", () => {
    it("starts once, with an identity made the first time", async () => {
        load();
        const first = session.startPeerNode();
        expect(session.startPeerNode()).toBe(first);
        await expect(first).resolves.toEqual(status());
        expect(core.callsOf("peerStart")).toEqual([{ identity: { key: "K" }, deviceName: "Pixel" }]);
        expect(JSON.parse(mockSecrets.get("music-peer-identity")!)).toEqual({ key: "K" });
        expect(state().status).toEqual(status());
        // Discovery follows whether the app is in front.
        expect(discovery()).toEqual([true]);
    });

    it("reuses the saved identity, and doesn't look for devices in the background", async () => {
        load({}, "background");
        mockSecrets.set("music-peer-identity", JSON.stringify({ key: "SAVED" }));
        await session.startPeerNode();
        expect(core.callsOf("peerNewIdentity")).toEqual([]);
        expect(core.callsOf("peerStart")[0].identity).toEqual({ key: "SAVED" });
        expect(discovery()).toEqual([false]);
    });

    it("can start again after failing", async () => {
        load();
        core.handle("peerStart", () => {
            throw "port taken";
        });
        await expect(session.startPeerNode()).rejects.toBeDefined();
        core.handle("peerStart", () => status());
        await expect(session.startPeerNode()).resolves.toEqual(status());
        // It listens only once.
        expect(appListeners).toHaveLength(1);
    });

    it("refreshes the status, ignoring a node that isn't running", async () => {
        load();
        core.handle("peerStatus", () => status({ port: 1 }));
        await session.refreshPeerStatus();
        expect(state().status).toEqual(status({ port: 1 }));
        core.handle("peerStatus", () => {
            throw "not started";
        });
        await session.refreshPeerStatus();
        expect(state().status).toEqual(status({ port: 1 }));
    });
});

describe("events from the node", () => {
    async function started(saved = { peer: true }) {
        load(saved);
        await session.startPeerNode();
    }

    it("refreshes the status", async () => {
        await started();
        core.handle("peerStatus", () => status({ port: 9 }));
        core.emitPeer("peer:status", null);
        await flush();
        expect(state().status!.port).toBe(9);
    });

    it("passes on library changes in peer mode only", async () => {
        await started();
        const changed = jest.fn();
        const off = session.onPeerLibraryChanged(changed);
        core.emitPeer("peer:changed", null);
        expect(changed).toHaveBeenCalledTimes(1);
        updateSettings({ peer: false });
        core.emitPeer("peer:changed", null);
        expect(changed).toHaveBeenCalledTimes(1);
        updateSettings({ peer: true });
        off();
        core.emitPeer("peer:changed", null);
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it("passes on songs that arrived", async () => {
        await started();
        const files = jest.fn();
        const off = session.onPeerFiles(files);
        core.emitPeer("peer:files", { received: 2 });
        expect(files).toHaveBeenCalledWith({ received: 2 });
        off();
        core.emitPeer("peer:files", {});
        expect(files).toHaveBeenCalledTimes(1);
    });

    it("leaves when another device removed the phone", async () => {
        await started();
        core.handle("peerDocument", () => {
            throw "gone";
        });
        core.handle("peerLeave", () => status({ enabled: false }));
        core.emitPeer("peer:removed", null);
        await flush();
        await flush();
        expect(settings().peer).toBe(false);
        expect(mockNotify).toHaveBeenCalledWith("Another device removed this phone from the library. It keeps its playlists and songs.");

        mockNotify.mockClear();
        core.emitPeer("peer:removed", null);
        await flush();
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("says when a device joined, and when the library moved to a server", async () => {
        await started();
        core.emitPeer("peer:paired", null);
        expect(mockNotify).toHaveBeenCalledWith("A device joined this library");

        core.emitPeer("peer:moved", null);
        await flush();
        expect(mockNotify).toHaveBeenCalledTimes(1);

        core.handle("peerStatus", () => status({ movedToServer: { serverId: "s", host: "box", at: "now" } }));
        core.emitPeer("peer:moved", null);
        await flush();
        await flush();
        expect(mockNotify).toHaveBeenLastCalledWith("This library moved to a server (box). Open Settings › Sync devices to join it.");
    });

    it("ignores events it doesn't know", async () => {
        await started();
        core.emitPeer("peer:other", null);
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("looks for devices and syncs when the app comes to the front, in peer mode", async () => {
        await started();
        core.handle("peerSyncNow", () => null);
        core.native.setPeerDiscovery.mockClear();
        appListeners[0]("background");
        appListeners[0]("active");
        await flush();
        expect(discovery()).toEqual([false, true]);
        expect(core.callsOf("peerSyncNow")).toHaveLength(1);

        updateSettings({ peer: false });
        appListeners[0]("active");
        await flush();
        expect(discovery()).toEqual([false, true, false]);
        expect(core.callsOf("peerSyncNow")).toHaveLength(1);
    });
});

describe("resuming at launch", () => {
    it("starts the node and reloads the library", async () => {
        load({ peer: true });
        const changed = jest.fn();
        session.onPeerLibraryChanged(changed);
        session.resumePeerSync();
        await flush();
        await flush();
        expect(changed).toHaveBeenCalled();
        expect(settings().peer).toBe(true);
    });

    it("turns peer mode off when the node isn't syncing any more", async () => {
        load({ peer: true });
        core.handle("peerStart", () => status({ enabled: false }));
        session.resumePeerSync();
        await flush();
        await flush();
        expect(settings().peer).toBe(false);
    });

    it("shows why it couldn't start", async () => {
        load({ peer: true });
        core.handle("peerStart", () => {
            throw "port taken";
        });
        session.resumePeerSync();
        await flush();
        await flush();
        expect(state().error).toMatch(/^Couldn't start syncing with other devices: /);
    });

    it("does nothing outside peer mode", () => {
        load();
        session.resumePeerSync();
        expect(core.native.call).not.toHaveBeenCalled();
    });

    it("syncs now only in peer mode, ignoring failures", async () => {
        load();
        session.syncPeersNow();
        updateSettings({ peer: true });
        core.handle("peerSyncNow", () => {
            throw "offline";
        });
        session.syncPeersNow();
        await flush();
        expect(core.callsOf("peerSyncNow")).toHaveLength(1);
    });
});

describe("starting and joining", () => {
    function seeded() {
        load();
        core.handle("readUserLibrary", () => JSON.stringify({ playlists: [{ id: "p" }], likedTracks: [{ trackId: "t" }] }));
        storage.writeJson("music-deleted-songs", [{ id: "d", trashUri: "content://trash/1", inTrash: true }]);
    }

    it("starts a library from the phone's own playlists, likes and deleted songs", async () => {
        seeded();
        core.handle("peerCreate", () => status({ pairingCode: "123" }));
        const changed = jest.fn();
        session.onPeerLibraryChanged(changed);
        const starting = session.startPeerSync();
        expect(state().busy).toBe(true);
        await expect(starting).resolves.toBe(true);
        // Where songs sit in the trash stays on the phone.
        expect(core.callsOf("peerCreate")).toEqual([
            { seed: { playlists: [{ id: "p" }], likedTracks: [{ trackId: "t" }], deletedSongs: [{ id: "d", inTrash: true }] } },
        ]);
        expect(state()).toMatchObject({ busy: false, error: null, status: { pairingCode: "123" } });
        expect(settings().peer).toBe(true);
        expect(mockDeleted.reset).toHaveBeenCalled();
        expect(discovery().at(-1)).toBe(true);
        expect(changed).toHaveBeenCalled();
    });

    it("joins another device's library", async () => {
        load();
        core.handle("readUserLibrary", () => null);
        core.handle("peerJoin", () => status());
        await expect(session.joinPeerLibrary("10.0.0.3:4000", "123456")).resolves.toBe(true);
        expect(core.callsOf("peerJoin")).toEqual([
            { address: "10.0.0.3:4000", code: "123456", seed: { playlists: [], likedTracks: [], deletedSongs: [] } },
        ]);
        expect(settings().peer).toBe(true);
        expect(mockNotify).toHaveBeenCalledWith("Joined. Playlists are syncing.");
    });

    it("fills in missing parts of the phone's own library", async () => {
        load();
        core.handle("readUserLibrary", () => "{}");
        core.handle("peerCreate", () => status());
        await session.startPeerSync();
        expect(core.callsOf("peerCreate")[0].seed).toEqual({ playlists: [], likedTracks: [], deletedSongs: [] });
    });

    it("refuses while the phone uses a server", async () => {
        const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
        load({ server });
        await expect(session.startPeerSync()).resolves.toBe(false);
        expect(state().error).toBe("This phone uses a server. Leave it first to sync with devices directly.");
        session.usePeerSession.setState({ error: null });
        await expect(session.joinPeerLibrary("a", "c")).resolves.toBe(false);
        expect(state().error).toMatch(/uses a server/);
        expect(core.native.call).not.toHaveBeenCalled();
    });

    it("shows what went wrong, and stays out of peer mode", async () => {
        load();
        core.handle("readUserLibrary", () => null);
        core.handle("peerJoin", () => {
            throw "Wrong code";
        });
        await expect(session.joinPeerLibrary("a", "c")).resolves.toBe(false);
        expect(state()).toMatchObject({ busy: false, error: expect.stringContaining("Wrong code") });
        expect(settings().peer).toBe(false);

        core.handle("peerCreate", () => {
            throw "disk full";
        });
        await expect(session.startPeerSync()).resolves.toBe(false);
        expect(state().error).toMatch(/disk full/);
    });

    it("words errors that aren't Errors", async () => {
        load();
        const Core = require("../../modules/music-core");
        jest.spyOn(Core, "call").mockRejectedValueOnce("plain");
        await session.openPairing();
        expect(state().error).toBe("plain");
    });
});

describe("leaving", () => {
    it("keeps the library as the phone's own, with its songs in the trash marked", async () => {
        load({ peer: true });
        core.handle("peerDocument", () => ({
            playlists: [{ id: "p" }],
            likedTracks: [{ trackId: "t" }],
            deletedSongs: [{ id: "a" }, { id: "b" }],
        }));
        core.handle("writeUserLibrary", () => null);
        core.handle("peerLeave", () => status({ enabled: false }));
        mockDeleted.trashUris = { a: "content://trash/a" };
        const changed = jest.fn();
        session.onPeerLibraryChanged(changed);

        await expect(session.leavePeerSync()).resolves.toBe(true);
        expect(JSON.parse(core.callsOf("writeUserLibrary")[0].contents as string)).toEqual({
            version: 1,
            userId: "local",
            playlists: [{ id: "p" }],
            likedTracks: [{ trackId: "t" }],
        });
        expect(storage.readJson("music-deleted-songs", [])).toEqual([
            { id: "a", inTrash: true, trashUri: "content://trash/a" },
            { id: "b", inTrash: false },
        ]);
        expect(mockDeleted.reset).toHaveBeenCalled();
        expect(state().status!.enabled).toBe(false);
        expect(settings().peer).toBe(false);
        expect(discovery().at(-1)).toBe(false);
        expect(changed).toHaveBeenCalled();
    });

    it("still leaves when the library can't be read", async () => {
        load({ peer: true });
        storage.writeJson("music-deleted-songs", [{ id: "keep" }]);
        core.handle("peerDocument", () => {
            throw "not started";
        });
        core.handle("peerLeave", () => status({ enabled: false }));
        await expect(session.leavePeerSync()).resolves.toBe(true);
        expect(core.callsOf("writeUserLibrary")).toEqual([]);
        expect(storage.readJson("music-deleted-songs", [])).toEqual([{ id: "keep" }]);
        expect(settings().peer).toBe(false);
    });

    it("stays in peer mode when leaving fails", async () => {
        load({ peer: true });
        core.handle("peerDocument", () => {
            throw "x";
        });
        core.handle("peerLeave", () => {
            throw "busy";
        });
        await expect(session.leavePeerSync()).resolves.toBe(false);
        expect(settings().peer).toBe(true);
        expect(state().error).toMatch(/busy/);
    });
});

describe("pairing, devices and addresses", () => {
    it("updates the status after each change", async () => {
        load({ peer: true });
        core.handle("peerOpenPairing", () => status({ pairingCode: "1" }));
        await session.openPairing();
        expect(state().status!.pairingCode).toBe("1");

        core.handle("peerClosePairing", () => null);
        await session.closePairing();
        expect(state().status!.pairingCode).toBeNull();

        core.handle("peerRemoveDevice", ({ deviceId }) => status({ devices: [peer(`kept-not-${deviceId}`, true)] }));
        await session.removePeerDevice("x");
        expect(state().status!.devices[0].id).toBe("kept-not-x");

        core.handle("peerRename", ({ name }) => status({ deviceName: name as string }));
        await session.renamePeerDevice("Phone 2");
        expect(state().status!.deviceName).toBe("Phone 2");

        core.handle("peerAddAddress", ({ address }) => status({ manualAddresses: [address as string] }));
        await expect(session.addPeerAddress("10.0.0.9")).resolves.toBe(true);
        expect(state().status!.manualAddresses).toEqual(["10.0.0.9"]);

        core.handle("peerRemoveAddress", () => status());
        await session.removePeerAddress("10.0.0.9");
        expect(state().status!.manualAddresses).toEqual([]);
    });

    it("closes pairing even when the node says no", async () => {
        load();
        core.handle("peerClosePairing", () => {
            throw "no";
        });
        await session.closePairing();
        expect(core.callsOf("peerStatus")).toHaveLength(1);
    });

    it("says when an address couldn't be added", async () => {
        load();
        core.handle("peerAddAddress", () => {
            throw "Not reachable";
        });
        await expect(session.addPeerAddress("x")).resolves.toBe(false);
        expect(state().error).toMatch(/Not reachable/);
    });

    it("lists devices showing a code every 2 s until stopped", async () => {
        jest.useFakeTimers();
        load();
        let polls = 0;
        core.handle("peerPairable", () => {
            polls++;
            if (polls === 2) throw "hiccup";
            return [{ deviceId: "x", name: "Laptop", address: "a" }];
        });
        const stop = session.watchPairableDevices();
        await jest.advanceTimersByTimeAsync(0);
        expect(polls).toBe(1);
        expect(state().pairable).toEqual([{ deviceId: "x", name: "Laptop", address: "a" }]);
        expect(discovery().at(-1)).toBe(true);

        // A failed poll keeps the list and tries again.
        await jest.advanceTimersByTimeAsync(2000);
        expect(polls).toBe(2);
        expect(state().pairable).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(2000);
        expect(polls).toBe(3);

        stop();
        expect(discovery().at(-1)).toBe(false);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(polls).toBe(3);
    });

    it("keeps looking for devices after stopping in peer mode", async () => {
        load({ peer: true });
        core.handle("peerPairable", () => []);
        const stop = session.watchPairableDevices();
        await flush();
        stop();
        expect(discovery().at(-1)).toBe(true);
    });

    // Known bug (docs/test-findings.md): the poll in flight turns discovery back on after stopping.
    it.failing("stops looking for devices when stopped while the first poll is still starting", async () => {
        load();
        core.handle("peerPairable", () => []);
        const stop = session.watchPairableDevices();
        // Closed at once: the node is still starting.
        stop();
        await flush();
        await flush();
        expect(discovery().at(-1)).toBe(false);
    });

    it("stops a poll that finishes after being stopped", async () => {
        load();
        let release!: (value: unknown) => void;
        core.handle("peerPairable", () => new Promise(resolve => (release = resolve)));
        const setTimeoutSpy = jest.spyOn(globalThis, "setTimeout");
        const stop = session.watchPairableDevices();
        await flush();
        await flush();
        stop();
        const before = setTimeoutSpy.mock.calls.filter(c => c[1] === 2000).length;
        release([]);
        await flush();
        expect(setTimeoutSpy.mock.calls.filter(c => c[1] === 2000).length).toBe(before);
    });
});
