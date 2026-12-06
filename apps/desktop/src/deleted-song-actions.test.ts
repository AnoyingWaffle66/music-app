import { renderHook } from "@testing-library/react";
import type { OnlineTrack } from "@music/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    forgetMenuItem,
    restoreDeletedSong,
    restoreMenuItem,
    searchOnlineMenuItem,
    setUpDeletedSongs,
    useRestoreStatus,
    useRestoreStore,
} from "./deleted-song-actions";
import { listenForDownloads, useDownloadStore } from "./online/download-store";
import { useSearchStore } from "./pages/songs/search-store";
import { useDeletedSongsStore, type DeletedSong } from "./stores/deleted-songs-store";
import { useLibraryStore } from "./stores/library-store";
import { useNavigationStore, useToastStore } from "./stores/ui-store";
import { flush, resetStore, track } from "./test/fixtures";
import { sessionMock } from "./test/session-mock";
import { emitEvent, invokeCalls, onInvoke } from "./test/tauri";

vi.mock("./server/server-session", async () => (await import("./test/session-mock")).sessionMock.module);
const replaceTrackId = vi.fn(async () => {});
vi.mock("./stores/collections-store", () => ({ replaceTrackId: (...args: unknown[]) => replaceTrackId(...(args as [])) }));

const deleted: DeletedSong = { ...track({ id: "d", title: "Gone", artist: "Band", duration: 200, isrc: "X1" }), deletedAt: "2026-01-01" };
const trashed: DeletedSong = { ...track({ id: "t", title: "Trashed", uri: "musicserver:t.mp3" }), deletedAt: "x", inTrash: true };
const match = { recordingId: "rec", title: "Gone" } as OnlineTrack;
const toast = () => useToastStore.getState().toasts[0]?.message;

let stops: (() => void)[] = [];

beforeEach(() => {
    sessionMock.reset();
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    useLibraryStore.setState({ musicFolder: "/m" });
    useRestoreStore.setState({ restoring: {} });
    useDownloadStore.setState({ jobs: {} });
    useDeletedSongsStore.setState({ songs: [deleted, trashed], byId: new Map([[deleted.id, deleted], [trashed.id, trashed]]), source: "local" });
    replaceTrackId.mockClear();
    onInvoke("online_match", match);
    onInvoke("start_download", "job");
});

afterEach(() => {
    stops.forEach(stop => stop());
    stops = [];
});

describe("restoreDeletedSong", () => {
    it("finds the song online and downloads it", async () => {
        await restoreDeletedSong(deleted);
        expect(invokeCalls("online_match")).toEqual([{ title: "Gone", artist: "Band", isrc: "X1", lengthMs: 200_000 }]);
        expect(useRestoreStore.getState().restoring).toEqual({ d: "rec" });
        expect(useDownloadStore.getState().jobs.rec).toBeDefined();
    });

    it("searches online itself when there's no exact match", async () => {
        onInvoke("online_match", null);
        await restoreDeletedSong({ ...deleted, artist: undefined, isrc: undefined, duration: undefined });
        expect(invokeCalls("online_match")[0]).toEqual({ title: "Gone", artist: "", isrc: null, lengthMs: null });
        expect(toast()).toContain("No exact match");
        expect(useSearchStore.getState()).toMatchObject({ query: "Gone", view: "online" });
        expect(useNavigationStore.getState().page).toEqual({ name: "songs" });
        expect(useRestoreStore.getState().restoring).toEqual({});
    });

    it("reports a failed lookup", async () => {
        onInvoke("online_match", () => Promise.reject({ kind: "network", message: "offline" }));
        await restoreDeletedSong(deleted);
        expect(toast()).toBe("Couldn't look up “Gone”: offline");
        expect(useRestoreStore.getState().restoring).toEqual({});
    });

    it("needs a music folder unless the library is the server's", async () => {
        useLibraryStore.setState({ musicFolder: null });
        await restoreDeletedSong(deleted);
        expect(toast()).toBe("Choose a music folder first");
        useLibraryStore.setState({ source: "server" });
        await restoreDeletedSong(deleted);
        expect(invokeCalls("online_match")).toHaveLength(1);
    });

    it("doesn't start twice while busy, but retries a failed download", async () => {
        useRestoreStore.setState({ restoring: { d: null } });
        await restoreDeletedSong(deleted);
        useRestoreStore.setState({ restoring: { d: "rec" } });
        useDownloadStore.setState({ jobs: { rec: { track: match, jobId: "j", state: "downloading", progress: 0.1, error: null, candidates: [] } } });
        await restoreDeletedSong(deleted);
        expect(invokeCalls("online_match")).toEqual([]);
        useDownloadStore.setState({ jobs: { rec: { track: match, jobId: "j", state: "failed", progress: null, error: "x", candidates: [] } } });
        await restoreDeletedSong(deleted);
        expect(invokeCalls("online_match")).toHaveLength(1);
        useRestoreStore.setState({ restoring: { d: "gone-job" } });
        await restoreDeletedSong(deleted);
        expect(invokeCalls("online_match")).toHaveLength(2);
    });
});

describe("useRestoreStatus", () => {
    it("follows the lookup and the download", () => {
        const { result, rerender } = renderHook(() => useRestoreStatus("d"));
        expect(result.current).toEqual({ kind: "idle" });
        useRestoreStore.setState({ restoring: { d: null } });
        rerender();
        expect(result.current).toEqual({ kind: "matching" });
        useRestoreStore.setState({ restoring: { d: "rec" } });
        useDownloadStore.setState({ jobs: { rec: { track: match, jobId: "j", state: "queued", progress: null, error: null, candidates: [] } } });
        rerender();
        expect(result.current).toMatchObject({ kind: "active", job: { state: "queued" } });
    });
});

describe("menu items", () => {
    it("restores from the server's trash", async () => {
        sessionMock.state.client = { restoreDeletedSong: vi.fn(async () => ({ ...trashed, uri: "A/t.mp3" })) };
        const item = restoreMenuItem(trashed);
        expect(item.label).toBe("Restore from the server's trash");
        item.onSelect();
        await vi.waitFor(() => expect(toast()).toBe("Restored “Trashed”"));
        expect(useLibraryStore.getState().byId.get("t")?.uri).toBe("musicserver:t.mp3");
        expect(useDeletedSongsStore.getState().byId.has("t")).toBe(false);
        expect(useRestoreStore.getState().restoring).toEqual({});
    });

    it("reports a failed restore, and ignores one while busy", async () => {
        sessionMock.state.client = { restoreDeletedSong: vi.fn(async () => Promise.reject(new Error("expired"))) };
        restoreMenuItem(trashed).onSelect();
        await vi.waitFor(() => expect(toast()).toBe("Couldn't restore “Trashed”: expired"));
        useRestoreStore.setState({ restoring: { t: null } });
        expect(restoreMenuItem(trashed).disabled).toBe(true);
        restoreMenuItem(trashed).onSelect();
        await flush();
        expect(sessionMock.state.client.restoreDeletedSong).toHaveBeenCalledTimes(1);
    });

    it("offers downloading again, searching and forgetting", async () => {
        const item = restoreMenuItem(deleted);
        expect(item).toMatchObject({ label: "Download again", disabled: false });
        item.onSelect();
        await vi.waitFor(() => expect(useRestoreStore.getState().restoring.d).toBe("rec"));
        searchOnlineMenuItem(deleted).onSelect();
        expect(useSearchStore.getState().query).toBe("Band Gone");
        forgetMenuItem(deleted).onSelect();
        expect(useDeletedSongsStore.getState().byId.has("d")).toBe(false);
    });
});

describe("setUpDeletedSongs", () => {
    it("puts a requested song back when its download finishes", async () => {
        stops.push(setUpDeletedSongs(), listenForDownloads());
        await restoreDeletedSong(deleted);
        await flush();
        const fresh = track({ id: "fresh", title: "Gone" });
        emitEvent("download:update", { recordingId: "rec", jobId: "job", state: "done", track: fresh });
        expect(useDeletedSongsStore.getState().byId.has("d")).toBe(false);
        expect(replaceTrackId).toHaveBeenCalledWith("d", "fresh");
        expect(useRestoreStore.getState().restoring).toEqual({});
    });

    it("recognizes a deleted song downloaded some other way", async () => {
        stops.push(setUpDeletedSongs(), listenForDownloads());
        await flush();
        useDownloadStore.setState({ jobs: { other: { track: match, jobId: "j", state: "downloading", progress: null, error: null, candidates: [] } } });
        emitEvent("download:update", { recordingId: "other", jobId: "j", state: "done", track: track({ id: "n", title: "Gone", isrc: "X1", duration: 200 }) });
        expect(replaceTrackId).toHaveBeenCalledWith("d", "n");
        emitEvent("download:update", { recordingId: "other2", jobId: "j", state: "done", track: track({ id: "q", title: "Unrelated", musicbrainzRecordingId: "m" }) });
        expect(replaceTrackId).toHaveBeenCalledTimes(1);
    });
});
