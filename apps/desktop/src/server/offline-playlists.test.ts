import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings, mergeSettings } from "../settings";
import { useCollectionsStore } from "../stores/collections-store";
import { useLibraryStore } from "../stores/library-store";
import { flush, playlist, resetStore, track } from "../test/fixtures";
import { emitEvent, invokeCalls, onInvoke } from "../test/tauri";
import {
    inDownloadedPlaylist,
    LIKED_DOWNLOAD_ID,
    refreshAvailability,
    syncDownloads,
    toggleDownload,
    toggleKeepSong,
    useIsDownloaded,
    useIsKept,
    useOfflineStore,
    useUnplayableOffline,
} from "./offline-playlists";

let connected = true;
vi.mock("./server-session", () => ({ isConnected: () => connected }));

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
const s1 = track({ id: "s1", uri: "musicserver:s1.mp3" });
const s2 = track({ id: "s2", uri: "musicserver:s2.mp3" });
const s3 = track({ id: "s3", uri: "musicserver:s3.mp3" });
const local = track({ id: "l1", uri: "/m/l1.mp3" });

beforeEach(() => {
    connected = true;
    mergeSettings({ server, downloadedPlaylists: [], keptSongs: [] });
    useOfflineStore.setState({ downloaded: new Set(), kept: new Set(), progress: null, available: null });
    resetStore(useLibraryStore);
    useLibraryStore.setState({ byId: new Map([s1, s2, s3, local].map(t => [t.id, t])) });
    useCollectionsStore.setState({
        playlists: [playlist("p", ["s1", "l1"]), playlist("q", ["s3"])],
        likedTracks: [{ trackId: "s2", likedAt: "x" }],
    });
    onInvoke("server_pin_sync", null);
    onInvoke("server_offline_ids", ["s1"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
    vi.restoreAllMocks();
    mergeSettings({ server: null });
});

const pinned = () => invokeCalls("server_pin_sync").at(-1)?.uris;

describe("downloads", () => {
    it("saves the server songs of downloaded playlists and kept songs", async () => {
        toggleDownload("p");
        await syncDownloads();
        expect(pinned()).toEqual(["musicserver:s1.mp3"]);
        expect(loadSettings().downloadedPlaylists).toEqual(["p"]);

        toggleDownload(LIKED_DOWNLOAD_ID);
        toggleKeepSong("s3");
        await vi.waitFor(() => expect(pinned()).toEqual(["musicserver:s3.mp3", "musicserver:s1.mp3", "musicserver:s2.mp3"]));
        expect(loadSettings().keptSongs).toEqual(["s3"]);

        toggleDownload("p");
        toggleKeepSong("s3");
        await vi.waitFor(() => expect(pinned()).toEqual(["musicserver:s2.mp3"]));
    });

    it("tells whether a downloaded playlist has a song", () => {
        useOfflineStore.setState({ downloaded: new Set(["p", LIKED_DOWNLOAD_ID]) });
        expect(inDownloadedPlaylist("s1")).toBe(true);
        expect(inDownloadedPlaylist("s2")).toBe(true);
        expect(inDownloadedPlaylist("s3")).toBe(false);
        useOfflineStore.setState({ downloaded: new Set() });
        expect(inDownloadedPlaylist("s2")).toBe(false);
    });

    it("shows progress while saving", async () => {
        const progress: unknown[] = [];
        useOfflineStore.subscribe(state => progress.push(state.progress));
        onInvoke("server_pin_sync", async () => {
            emitEvent("pin:progress", { done: 1, total: 3 });
            emitEvent("pin:progress", { done: 3, total: 3 });
        });
        await syncDownloads();
        // Shown while songs remain, cleared when done (later updates are availability).
        expect(progress.slice(0, 2)).toEqual([{ done: 1, total: 3 }, null]);
        expect(useOfflineStore.getState().progress).toBeNull();
    });

    it("logs a failed save", async () => {
        onInvoke("server_pin_sync", () => Promise.reject("disk full"));
        await syncDownloads();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    });

    it("does nothing without a server, and only refreshes availability offline", async () => {
        mergeSettings({ server: null });
        await syncDownloads();
        mergeSettings({ server });
        connected = false;
        await syncDownloads();
        expect(invokeCalls("server_pin_sync")).toEqual([]);
    });

    it("runs once more when asked during a sync", async () => {
        let release!: () => void;
        onInvoke("server_pin_sync", () => new Promise<void>(r => (release = r)));
        const first = syncDownloads();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));
        expect(syncDownloads()).toBe(first);
        onInvoke("server_pin_sync", null);
        release();
        await first;
        await vi.waitFor(() => expect(invokeCalls("server_pin_sync")).toHaveLength(2));
    });

    it("re-saves after playlists change, once the changes settle", async () => {
        vi.useFakeTimers();
        useCollectionsStore.setState({ playlists: [] }); // nothing downloaded: ignored
        useOfflineStore.setState({ downloaded: new Set(["p"]) });
        useCollectionsStore.setState({ playlists: [playlist("p", ["s1"])] });
        useCollectionsStore.setState({ playlists: [playlist("p", ["s1", "s3"])] });
        useCollectionsStore.setState({ status: "ready" }); // lists unchanged: ignored
        await vi.advanceTimersByTimeAsync(2999);
        expect(invokeCalls("server_pin_sync")).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await flush(20);
        expect(pinned()).toEqual(["musicserver:s1.mp3", "musicserver:s3.mp3"]);
        vi.useRealTimers();
    });
});

describe("availability", () => {
    it("knows which songs can play offline", async () => {
        useLibraryStore.setState({ offline: true });
        await vi.waitFor(() => expect(useOfflineStore.getState().available).toEqual(new Set(["s1"])));
        const { result } = renderHook(() => [useUnplayableOffline(s1), useUnplayableOffline(s2), useUnplayableOffline(local), useUnplayableOffline(null)]);
        expect(result.current).toEqual([false, true, false, false]);

        useLibraryStore.setState({ offline: false });
        await vi.waitFor(() => expect(useOfflineStore.getState().available).toBeNull());
    });

    it("treats an unknown answer as everything playable", async () => {
        useLibraryStore.setState({ offline: true });
        onInvoke("server_offline_ids", () => Promise.reject("x"));
        await refreshAvailability();
        expect(useOfflineStore.getState().available).toBeNull();
    });

    it("hooks tell whether a playlist is downloaded or a song kept", () => {
        useOfflineStore.setState({ downloaded: new Set(["p"]), kept: new Set(["s3"]) });
        const { result } = renderHook(() => [useIsDownloaded("p"), useIsDownloaded("q"), useIsKept("s3"), useIsKept("s1")]);
        expect(result.current).toEqual([true, false, true, false]);
    });
});
