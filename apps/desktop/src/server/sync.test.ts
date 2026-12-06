import { ServerUserLibraryStore, saveOutbox } from "@music/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { flush, resetStore, track } from "../test/fixtures";
import { emitEvent, invokeCalls, onInvoke } from "../test/tauri";
import { relativeTo, runSync, updatePending, useSyncStore } from "./sync";

const client = { library: vi.fn(), importPlaylists: vi.fn(), importLikes: vi.fn() };
let connected = true;
vi.mock("./server-session", () => ({
    serverClient: async () => client,
    isConnected: () => connected,
    describeServerError: (error: unknown) => `described ${error}`,
}));
const syncDownloads = vi.fn(async () => {});
vi.mock("./offline-playlists", () => ({ syncDownloads: () => syncDownloads() }));
let store: unknown = null;
const refreshCollectionsQuietly = vi.fn(async () => {});
vi.mock("../stores/collections-store", () => ({
    currentUserLibraryStore: () => store,
    refreshCollectionsQuietly: () => refreshCollectionsQuietly(),
}));
const refreshQuietly = vi.fn(async () => {});
vi.mock("../stores/library-store", () => ({ useLibraryStore: { getState: () => ({ refreshQuietly }) } }));
vi.mock("../user-library/session", () => ({
    createLocalUserLibraryStore: () => ({ listPlaylists: async () => localPlaylists, listLikedTracks: async () => [] }),
}));
let localPlaylists: unknown[] = [];

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "n", deviceId: "d" };

beforeEach(() => {
    resetStore(useSyncStore);
    connected = true;
    store = null;
    localPlaylists = [];
    mergeSettings({ server, musicFolder: null });
    client.library.mockReset().mockResolvedValue({ tracks: [] });
    client.importPlaylists.mockReset().mockResolvedValue({ imported: 1, skipped: 0 });
    [syncDownloads, refreshCollectionsQuietly, refreshQuietly].forEach(m => m.mockClear());
});

afterEach(() => {
    vi.restoreAllMocks();
    mergeSettings({ server: null });
});

describe("relativeTo", () => {
    it("makes a path relative with forward slashes", () => {
        expect(relativeTo("/music/", "/music/a/b.mp3")).toBe("a/b.mp3");
        expect(relativeTo("C:\\Music", "C:\\Music\\A\\b.mp3")).toBe("A/b.mp3");
        expect(relativeTo("/music", "/elsewhere/x.mp3")).toBe("elsewhere/x.mp3");
    });
});

describe("updatePending", () => {
    it("counts queued changes for the server, and listens for new ones", () => {
        saveOutbox("srv", [{ kind: "setLiked", trackId: "a", liked: true }]);
        window.dispatchEvent(new Event("music-outbox-changed"));
        expect(useSyncStore.getState().pending).toBe(1);
        mergeSettings({ server: null });
        updatePending();
        expect(useSyncStore.getState().pending).toBe(0);
    });
});

describe("runSync", () => {
    it("does nothing without a connected server", async () => {
        connected = false;
        await runSync();
        mergeSettings({ server: null });
        connected = true;
        await runSync();
        expect(syncDownloads).not.toHaveBeenCalled();
    });

    it("runs every step and records when it finished", async () => {
        const steps: (string | null)[] = [];
        useSyncStore.subscribe(state => steps.push(state.step));
        await runSync();
        expect([...new Set(steps)]).toEqual([
            null,
            "Sending changes made offline…",
            "Copying this device's playlists and likes…",
            "Uploading this device's songs…",
            "Saving downloaded playlists…",
        ]);
        expect(useSyncStore.getState()).toMatchObject({ running: false, step: null, error: null, syncedAt: expect.any(Number) });
        expect(syncDownloads).toHaveBeenCalled();
    });

    it("flushes queued offline changes", async () => {
        const flushed = vi.fn(async () => 1);
        store = Object.assign(Object.create(ServerUserLibraryStore.prototype), { pending: () => 2, flush: flushed });
        await runSync();
        expect(flushed).toHaveBeenCalled();
        expect(refreshCollectionsQuietly).toHaveBeenCalled();
    });

    it("skips a server store with nothing queued", async () => {
        const flushed = vi.fn();
        store = Object.assign(Object.create(ServerUserLibraryStore.prototype), { pending: () => 0, flush: flushed });
        await runSync();
        expect(flushed).not.toHaveBeenCalled();
    });

    it("copies this device's playlists once and refreshes", async () => {
        localPlaylists = [{ id: "p" }];
        await runSync();
        expect(client.importPlaylists).toHaveBeenCalled();
        expect(refreshCollectionsQuietly).toHaveBeenCalledTimes(1);
        await runSync();
        expect(client.importPlaylists).toHaveBeenCalledTimes(1);
    });

    it("uploads songs the server lacks, with progress", async () => {
        mergeSettings({ musicFolder: "/m" });
        onInvoke("scan_music_folder", [track({ id: "a", uri: "/m/x/a.mp3" }), track({ id: "b", uri: "/m/b.mp3" })]);
        client.library.mockResolvedValue({ tracks: [{ id: "b" }] });
        const uploads: unknown[] = [];
        useSyncStore.subscribe(state => uploads.push(state.upload));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onInvoke("server_upload", async () => {
            emitEvent("upload:update", { done: 1, total: 1 });
            return { uploaded: 0, existing: 0, failures: [{ relativePath: "x/a.mp3", error: "disk" }] };
        });
        await runSync();
        expect(invokeCalls("server_upload")).toEqual([{ files: [{ path: "/m/x/a.mp3", relativePath: "x/a.mp3" }] }]);
        expect(uploads).toContainEqual({ done: 0, total: 1 });
        expect(uploads).toContainEqual({ done: 1, total: 1 });
        expect(warn).toHaveBeenCalled();
        expect(refreshQuietly).toHaveBeenCalled();
    });

    it("uploads nothing when the server has everything", async () => {
        mergeSettings({ musicFolder: "/m" });
        onInvoke("scan_music_folder", [track({ id: "a" })]);
        client.library.mockResolvedValue({ tracks: [{ id: "a" }] });
        onInvoke("server_upload", { uploaded: 1, existing: 0, failures: [] });
        await runSync();
        expect(invokeCalls("server_upload")).toEqual([]);
    });

    it("uploads without warnings when everything goes up", async () => {
        mergeSettings({ musicFolder: "/m" });
        onInvoke("scan_music_folder", [track({ id: "a", uri: "/m/a.mp3" })]);
        const warn = vi.spyOn(console, "warn");
        onInvoke("server_upload", { uploaded: 1, existing: 0, failures: [] });
        await runSync();
        expect(warn).not.toHaveBeenCalled();
    });

    it("reports a failure", async () => {
        syncDownloads.mockRejectedValueOnce("boom");
        await runSync();
        expect(useSyncStore.getState()).toMatchObject({ running: false, error: "described boom", syncedAt: null });
    });

    it("runs once more when asked during a sync", async () => {
        let release!: () => void;
        syncDownloads.mockImplementationOnce(() => new Promise<void>(r => (release = r)));
        const first = runSync();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));
        const second = runSync();
        const third = runSync();
        expect(second).toBe(first);
        expect(third).toBe(first);
        release();
        await first;
        await vi.waitFor(() => expect(syncDownloads).toHaveBeenCalledTimes(2));
    });
});
