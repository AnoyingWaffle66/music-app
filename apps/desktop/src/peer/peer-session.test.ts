import type { Track } from "@music/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, track } from "../test/fixtures";
import { emitEvent, invokeCalls, listenerCount, onInvoke } from "../test/tauri";
import type { PeerStatus } from "./peer-session";

const fakes = vi.hoisted(() => ({
    refreshCollectionsQuietly: vi.fn(async () => {}),
    switchCollectionsToCurrentMode: vi.fn(async () => {}),
    refreshDeletedSongs: vi.fn(async () => {}),
    switchDeletedSongsToCurrentMode: vi.fn(async () => {}),
    trashDeletedElsewhere: vi.fn(async (tracks: Track[]) => tracks.map(t => t.id)),
}));

vi.mock("../stores/collections-store", () => ({
    refreshCollectionsQuietly: fakes.refreshCollectionsQuietly,
    switchCollectionsToCurrentMode: fakes.switchCollectionsToCurrentMode,
}));
vi.mock("../stores/deleted-songs-store", async importOriginal => ({
    ...(await importOriginal<typeof import("../stores/deleted-songs-store")>()),
    refreshDeletedSongs: fakes.refreshDeletedSongs,
    switchDeletedSongsToCurrentMode: fakes.switchDeletedSongsToCurrentMode,
}));
vi.mock("../track-edit-actions", () => ({ trashDeletedElsewhere: fakes.trashDeletedElsewhere }));

type Modules = {
    peer: typeof import("./peer-session");
    settings: typeof import("../settings");
    library: typeof import("../stores/library-store")["useLibraryStore"];
    deleted: typeof import("../stores/deleted-songs-store");
    toasts: () => string[];
};
let m: Modules;

const status = (fields: Partial<PeerStatus> = {}): PeerStatus => ({
    deviceId: "me",
    deviceName: "PC",
    port: 1,
    addresses: [],
    enabled: true,
    devices: [],
    pairingCode: null,
    pairingExpiresInSecs: null,
    manualAddresses: [],
    movedToServer: null,
    ...fields,
});

const server = { host: "h", port: 1, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

async function load(settings: Record<string, unknown> = {}): Promise<Modules> {
    vi.resetModules();
    const s = await import("../settings");
    s.mergeSettings(settings);
    const ui = await import("../stores/ui-store");
    m = {
        peer: await import("./peer-session"),
        settings: s,
        library: (await import("../stores/library-store")).useLibraryStore,
        deleted: await import("../stores/deleted-songs-store"),
        toasts: () => ui.useToastStore.getState().toasts.map(t => t.message),
    };
    return m;
}

const state = () => m.peer.usePeerSession.getState();

beforeEach(() => {
    Object.values(fakes).forEach(f => f.mockClear());
    onInvoke("default_device_name", "My PC");
    onInvoke("peer_start", status());
    onInvoke("peer_status", status());
    onInvoke("peer_set_songs", undefined);
    onInvoke("peer_set_pull_folder", undefined);
    onInvoke("peer_sync_now", undefined);
    onInvoke("read_user_library", JSON.stringify({ playlists: [1], likedTracks: [2] }));
    onInvoke("write_user_library", undefined);
});

afterEach(() => vi.useRealTimers());

describe("firewall", () => {
    it("checks it and lets the devices in", async () => {
        await load({ peer: true });
        onInvoke("peer_firewall_status", { blocked: true, publicNetwork: false });
        onInvoke("peer_firewall_allow", undefined);
        await m.peer.checkFirewall();
        expect(state().firewall).toEqual({ blocked: true, publicNetwork: false });
        expect(await m.peer.allowThroughFirewall()).toBe(true);
        expect(invokeCalls("peer_sync_now")).toHaveLength(1);
        expect(state().allowingFirewall).toBe(false);
    });

    it("reports a refusal and a failed check", async () => {
        await load();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onInvoke("peer_firewall_status", () => Promise.reject("no"));
        await m.peer.checkFirewall();
        expect(warn).toHaveBeenCalled();
        onInvoke("peer_firewall_allow", () => Promise.reject("declined"));
        expect(await m.peer.allowThroughFirewall()).toBe(false);
        expect(state().error).toBe("declined");
        warn.mockRestore();
    });
});

describe("startPeerNode", () => {
    it("starts once with this device's name and listens to the node", async () => {
        await load();
        const [a, b] = [m.peer.startPeerNode(), m.peer.startPeerNode()];
        expect(a).toBe(b);
        expect(await a).toEqual(status());
        expect(invokeCalls("peer_start")).toEqual([{ deviceName: "My PC" }]);
        expect(listenerCount("peer:changed")).toBe(1);
        expect(state().status).toEqual(status());
    });

    it("falls back to a generic name and can be retried after failing", async () => {
        await load();
        onInvoke("default_device_name", () => Promise.reject("x"));
        onInvoke("peer_start", () => Promise.reject("port in use"));
        await expect(m.peer.startPeerNode()).rejects.toBe("port in use");
        onInvoke("peer_start", status());
        await m.peer.startPeerNode();
        expect(invokeCalls("peer_start")).toEqual([{ deviceName: "Desktop" }, { deviceName: "Desktop" }]);
    });
});

describe("node events", () => {
    beforeEach(async () => {
        await load({ peer: true });
        await m.peer.startPeerNode();
    });

    it("refreshes the status and announces a new device", async () => {
        onInvoke("peer_status", status({ deviceName: "Renamed" }));
        emitEvent("peer:status");
        await vi.waitFor(() => expect(state().status?.deviceName).toBe("Renamed"));
        emitEvent("peer:paired");
        expect(m.toasts()).toContain("A device joined this library");
    });

    it("reloads the library when another device changed it", async () => {
        const listener = vi.fn();
        const stop = m.peer.onPeerLibraryChanged(listener);
        emitEvent("peer:changed");
        await vi.waitFor(() => expect(listener).toHaveBeenCalled());
        expect(fakes.refreshCollectionsQuietly).toHaveBeenCalled();
        expect(fakes.refreshDeletedSongs).toHaveBeenCalled();
        stop();
    });

    it("shows songs arriving and adds them to the library", async () => {
        onInvoke("peer_tracks", (args: { paths: string[] }) => args.paths.map(p => track({ id: p, title: `T${p}` })));
        emitEvent("peer:files", { kind: "progress", done: 1, total: 3 });
        expect(state().receiving).toEqual({ done: 1, total: 3 });
        emitEvent("peer:files", { kind: "received", paths: ["a"], total: 1 });
        await vi.waitFor(() => expect(m.toasts()).toContain("“Ta” came from another device"));
        expect(m.library.getState().byId.has("a")).toBe(true);
        emitEvent("peer:files", { kind: "received", paths: ["b", "c"], total: 2 });
        await vi.waitFor(() => expect(m.toasts()).toContain("2 songs came from your other devices"));
        emitEvent("peer:files", { kind: "received", paths: [], total: 0 });
        emitEvent("peer:files", { kind: "inventory" });
        expect(state().receiving).toBeNull();
    });

    it("logs songs it couldn't add", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("peer_tracks", () => Promise.reject("bad"));
        emitEvent("peer:files", { kind: "received", paths: ["a"], total: 1 });
        await vi.waitFor(() => expect(error).toHaveBeenCalled());
        error.mockRestore();
    });

    it("leaves the library when another device removes this one", async () => {
        onInvoke("peer_document", { playlists: [], likedTracks: [], deletedSongs: [] });
        onInvoke("peer_leave", status({ enabled: false }));
        emitEvent("peer:removed");
        await vi.waitFor(() => expect(m.toasts()[0]).toContain("removed this one"));
        expect(m.settings.loadSettings().peer).toBe(false);
    });

    it("tells listeners the library moved to a server", async () => {
        const listener = vi.fn();
        m.peer.onPeerLibraryMoved(listener)();
        const kept = vi.fn();
        m.peer.onPeerLibraryMoved(kept);
        emitEvent("peer:moved");
        await vi.waitFor(() => expect(kept).toHaveBeenCalled());
        expect(listener).not.toHaveBeenCalled();
    });
});

describe("sharing songs", () => {
    it("tells the node this computer's songs a moment after they change", async () => {
        vi.useFakeTimers();
        await load({ peer: true });
        m.library.setState({ musicFolder: "/m", status: "ready", source: "local" });
        await m.peer.startPeerNode();
        m.library.setState({ tracks: [track({ id: "a" })] });
        m.library.setState({ tracks: [track({ id: "a" }), track({ id: "b" })] });
        await vi.advanceTimersByTimeAsync(1000);
        expect(invokeCalls("peer_set_songs")).toHaveLength(1);
        expect(invokeCalls("peer_set_songs")[0]!.tracks).toHaveLength(2);
        expect(invokeCalls("peer_set_pull_folder")).toEqual([{ folder: "/m" }]);
    });

    it("doesn't share a server library or one still loading, and logs a failure", async () => {
        vi.useFakeTimers();
        await load({ peer: true });
        await m.peer.startPeerNode();
        m.library.setState({ musicFolder: "/m", status: "scanning" });
        await vi.advanceTimersByTimeAsync(1000);
        m.library.setState({ status: "ready", source: "server", musicFolder: "/x" });
        await vi.advanceTimersByTimeAsync(1000);
        expect(invokeCalls("peer_set_songs")).toEqual([]);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onInvoke("peer_set_songs", () => Promise.reject("x"));
        m.library.setState({ source: "local", musicFolder: "/m" });
        await vi.advanceTimersByTimeAsync(1000);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
        m.settings.mergeSettings({ peer: false });
        m.library.setState({ musicFolder: "/n" });
        await vi.advanceTimersByTimeAsync(1000);
        expect(invokeCalls("peer_set_songs")).toHaveLength(1);
    });
});

describe("songs deleted elsewhere", () => {
    async function setUp() {
        await load({ peer: true });
        m.library.setState({ status: "ready", source: "local" });
        m.library.getState().addTracks([track({ id: "a", title: "A" }), track({ id: "b", title: "B" }), track({ id: "c" })]);
        await m.peer.startPeerNode();
    }
    const deletedList = (...ids: string[]) =>
        m.deleted.useDeletedSongsStore.setState({ source: "peer", songs: ids.map(id => ({ ...track({ id }), deletedAt: "x" })) });

    it("moves them to the Recycle Bin once each", async () => {
        await setUp();
        m.deleted.savePeerHandledIds(new Set(["c"]));
        deletedList("a", "c", "gone");
        await vi.waitFor(() => expect(m.toasts()).toContain("A song deleted on another device was moved to the Recycle Bin"));
        expect(fakes.trashDeletedElsewhere).toHaveBeenCalledWith([expect.objectContaining({ id: "a" })]);
        expect([...m.deleted.peerHandledIds()].sort()).toEqual(["a", "c", "gone"]);
    });

    it("counts several, and stays quiet when none were here", async () => {
        await setUp();
        deletedList("a", "b");
        await vi.waitFor(() => expect(m.toasts()).toContain("2 songs deleted on other devices were moved to the Recycle Bin"));
        fakes.trashDeletedElsewhere.mockResolvedValueOnce([]);
        deletedList("x");
        await flush(10);
        expect(m.toasts()).toHaveLength(1);
    });

    it("leaves a list that isn't the shared one alone", async () => {
        await setUp();
        m.deleted.useDeletedSongsStore.setState({ source: "local", songs: [] });
        m.peer.syncPeersNow();
        await flush();
        expect(fakes.trashDeletedElsewhere).not.toHaveBeenCalled();
        expect(invokeCalls("peer_sync_now")).toHaveLength(1);
    });
});

describe("starting and joining", () => {
    it("starts a library from this device's playlists, likes and deleted songs", async () => {
        await load();
        localStorage.setItem("music-deleted-songs", JSON.stringify([{ id: "d" }]));
        onInvoke("peer_create", status({ deviceName: "Created" }));
        const changed = vi.fn();
        m.peer.onPeerLibraryChanged(changed);
        expect(await m.peer.startPeerSync()).toBe(true);
        expect(invokeCalls("peer_create")).toEqual([{ seed: { playlists: [1], likedTracks: [2], deletedSongs: [{ id: "d" }] } }]);
        expect(m.peer.isPeerMode()).toBe(true);
        expect(fakes.switchCollectionsToCurrentMode).toHaveBeenCalled();
        expect(changed).toHaveBeenCalled();
        expect(state().busy).toBe(false);
    });

    it("joins another device's library, seeding with an empty one when unreadable", async () => {
        await load();
        onInvoke("read_user_library", null);
        localStorage.setItem("music-deleted-songs", "{bad");
        onInvoke("peer_join", status());
        expect(await m.peer.joinPeerLibrary("10.0.0.2:1", "1234")).toBe(true);
        expect(invokeCalls("peer_join")).toEqual([{ address: "10.0.0.2:1", code: "1234", seed: { playlists: [], likedTracks: [], deletedSongs: [] } }]);
        expect(m.toasts()).toContain("Joined. Playlists and songs are syncing.");
        localStorage.setItem("music-deleted-songs", JSON.stringify({ not: "a list" }));
        await m.peer.joinPeerLibrary("a", "b");
        expect(invokeCalls("peer_join")[1]!.seed).toMatchObject({ deletedSongs: [] });
    });

    it("refuses while a server is set up, and shows failures", async () => {
        await load({ server });
        expect(await m.peer.startPeerSync()).toBe(false);
        expect(await m.peer.joinPeerLibrary("a", "b")).toBe(false);
        expect(state().error).toContain("uses a server");
        await load({ server: null });
        onInvoke("peer_create", () => Promise.reject("disk full"));
        expect(await m.peer.startPeerSync()).toBe(false);
        expect(state().error).toBe("disk full");
        onInvoke("peer_join", () => Promise.reject("wrong code"));
        expect(await m.peer.joinPeerLibrary("a", "b")).toBe(false);
        expect(state().error).toBe("wrong code");
    });
});

describe("leaving", () => {
    it("keeps the shared library as this device's own", async () => {
        await load({ peer: true });
        onInvoke("peer_document", { playlists: ["p"], likedTracks: ["l"], deletedSongs: [{ id: "d" }] });
        onInvoke("peer_leave", status({ enabled: false }));
        expect(await m.peer.leavePeerSync()).toBe(true);
        expect(JSON.parse(invokeCalls("write_user_library")[0]!.contents as string)).toEqual({ version: 1, userId: "local", playlists: ["p"], likedTracks: ["l"] });
        expect(localStorage.getItem("music-deleted-songs")).toBe(JSON.stringify([{ id: "d" }]));
        expect(invokeCalls("peer_set_pull_folder")).toEqual([{ folder: null }]);
        expect(m.peer.isPeerMode()).toBe(false);
    });

    it("leaves without a document, and reports a failure", async () => {
        await load({ peer: true });
        onInvoke("peer_document", () => Promise.reject("none"));
        onInvoke("peer_set_pull_folder", () => Promise.reject("x"));
        onInvoke("peer_leave", status({ enabled: false }));
        expect(await m.peer.leavePeerSync()).toBe(true);
        expect(invokeCalls("write_user_library")).toEqual([]);
        onInvoke("peer_leave", () => Promise.reject("stuck"));
        expect(await m.peer.leavePeerSync()).toBe(false);
    });
});

describe("devices and pairing", () => {
    it("runs each action and keeps the new status", async () => {
        await load();
        onInvoke("peer_open_pairing", status({ pairingCode: "1234" }));
        onInvoke("peer_close_pairing", undefined);
        onInvoke("peer_remove_device", status({ devices: [] }));
        onInvoke("peer_rename", status({ deviceName: "New" }));
        onInvoke("peer_add_address", status({ manualAddresses: ["x"] }));
        onInvoke("peer_remove_address", status({ manualAddresses: [] }));
        await m.peer.openPairing();
        expect(state().status?.pairingCode).toBe("1234");
        await m.peer.closePairing();
        expect(state().status?.pairingCode).toBeNull();
        await m.peer.removePeerDevice("other");
        expect(await m.peer.renamePeerDevice("New")).toBe(true);
        expect(await m.peer.addPeerAddress("x")).toBe(true);
        await m.peer.removePeerAddress("x");
        expect(invokeCalls("peer_remove_device")).toEqual([{ deviceId: "other" }]);
        onInvoke("peer_rename", () => Promise.reject("x"));
        onInvoke("peer_add_address", () => Promise.reject("x"));
        expect(await m.peer.renamePeerDevice("y")).toBe(false);
        expect(await m.peer.addPeerAddress("y")).toBe(false);
        onInvoke("peer_close_pairing", () => Promise.reject("x"));
        onInvoke("peer_status", () => Promise.reject("not started"));
        await m.peer.closePairing();
    });

    it("polls for devices showing a code until stopped", async () => {
        vi.useFakeTimers();
        await load();
        let calls = 0;
        onInvoke("peer_pairable", () => (++calls === 2 ? Promise.reject("x") : [{ deviceId: "o", name: "Phone", address: "a" }]));
        const stop = m.peer.watchPairableDevices();
        await vi.advanceTimersByTimeAsync(0);
        expect(state().pairable).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(4000);
        expect(calls).toBe(3);
        stop();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(calls).toBe(3);
    });

    it("stops polling while a poll is in flight", async () => {
        await load();
        let release!: () => void;
        onInvoke("peer_start", () => new Promise(r => (release = () => r(status()))));
        onInvoke("peer_pairable", []);
        const stop = m.peer.watchPairableDevices();
        await vi.waitFor(() => expect(release).toBeDefined());
        stop();
        release();
        await flush(10);
        expect(invokeCalls("peer_pairable")).toHaveLength(1);
    });
});

describe("resumePeerSync", () => {
    it("does nothing outside peer mode", async () => {
        await load();
        m.peer.resumePeerSync();
        await flush();
        expect(invokeCalls("peer_start")).toEqual([]);
    });

    it("starts the node and shares songs", async () => {
        await load({ peer: true });
        m.peer.resumePeerSync();
        await vi.waitFor(() => expect(state().status).not.toBeNull());
        expect(m.peer.isPeerMode()).toBe(true);
    });

    it("goes back to this device's library when the node lost it", async () => {
        await load({ peer: true });
        onInvoke("peer_start", status({ enabled: false }));
        m.peer.resumePeerSync();
        await vi.waitFor(() => expect(m.peer.isPeerMode()).toBe(false));
        expect(fakes.switchDeletedSongsToCurrentMode).toHaveBeenCalled();
    });

    it("shows a node that won't start", async () => {
        await load({ peer: true });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("peer_start", () => Promise.reject("port"));
        m.peer.resumePeerSync();
        await vi.waitFor(() => expect(state().error).toBe("Couldn't start syncing with other devices: port"));
        error.mockRestore();
    });
});

describe("after moving to a server", () => {
    const moved = { serverId: "s", host: "h", at: "2026-01-02T00:00:00Z" };
    const other = (lastSyncAt: string | null) => ({ id: "o", name: "Phone", thisDevice: false, online: true, lastSyncAt, error: null });
    const me = { id: "me", name: "PC", thisDevice: true, online: true, lastSyncAt: null, error: null };

    it("keeps answering until every device has synced since", async () => {
        vi.useFakeTimers();
        await load({ peerMoved: true, server });
        onInvoke("peer_start", status({ movedToServer: moved, devices: [me, other("2026-01-01T00:00:00Z")] }));
        onInvoke("peer_status", status({ movedToServer: moved, devices: [me, other("2026-01-03T00:00:00Z")] }));
        onInvoke("peer_leave", status({ enabled: false }));
        m.peer.resumePeerSync();
        await vi.advanceTimersByTimeAsync(0);
        expect(invokeCalls("peer_leave")).toEqual([]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(invokeCalls("peer_leave")).toHaveLength(1);
        expect(m.settings.loadSettings().peerMoved).toBe(false);
        // Finished: nothing more to do.
        await m.peer.finishMove();
        expect(invokeCalls("peer_leave")).toHaveLength(1);
    });

    it("finishes at once when the server was removed, or a device was never heard", async () => {
        await load({ peerMoved: true });
        onInvoke("peer_leave", status({ enabled: false }));
        onInvoke("peer_set_pull_folder", () => Promise.reject("x"));
        m.peer.resumePeerSync();
        await vi.waitFor(() => expect(m.settings.loadSettings().peerMoved).toBe(false));

        await load({ peerMoved: true, server });
        onInvoke("peer_start", status({ movedToServer: moved, devices: [other(null)] }));
        m.peer.resumePeerSync();
        await flush(10);
        expect(m.settings.loadSettings().peerMoved).toBe(true);
        m.peer.watchMove();
        vi.useFakeTimers();
    });

    it("finishes when another device removes this one, and retries a failure later", async () => {
        await load({ peerMoved: true, server });
        await m.peer.startPeerNode();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onInvoke("peer_leave", () => Promise.reject("x"));
        emitEvent("peer:removed");
        await vi.waitFor(() => expect(warn).toHaveBeenCalled());
        expect(m.settings.loadSettings().peerMoved).toBe(true);
        warn.mockRestore();
        onInvoke("peer_leave", status({ enabled: false }));
        onInvoke("peer_status", status({ enabled: false }));
        await m.peer.refreshPeerStatus();
        await vi.waitFor(() => expect(m.settings.loadSettings().peerMoved).toBe(false));
    });

    it("ignores being removed outside peer mode", async () => {
        await load();
        await m.peer.startPeerNode();
        emitEvent("peer:removed");
        emitEvent("peer:changed");
        await flush(10);
        expect(m.toasts()).toEqual([]);
        expect(fakes.refreshCollectionsQuietly).not.toHaveBeenCalled();
        m.peer.resumePeerSync();
        expect(await m.peer.finishMove()).toBeUndefined();
    });
});
