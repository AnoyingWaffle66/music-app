import type { DownloadUpdate, OnlineTrack } from "@music/shared-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLibraryStore } from "../stores/library-store";
import { flush, resetStore, track } from "../test/fixtures";
import { sessionMock } from "../test/session-mock";
import { emitEvent, invokeCalls, onInvoke } from "../test/tauri";
import { applyServerDownloadUpdate, listenForDownloads, onDownloadDone, useDownloadStore } from "./download-store";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

const song = { recordingId: "r1", title: "Song" } as OnlineTrack;
const jobs = () => useDownloadStore.getState().jobs;

beforeEach(() => {
    sessionMock.reset();
    useDownloadStore.setState({ jobs: {} });
    resetStore(useLibraryStore);
    useLibraryStore.setState({ musicFolder: "/m" });
    onInvoke("start_download", "job1");
    onInvoke("cancel_download", true);
});

function update(fields: Partial<DownloadUpdate> & { state: string }): DownloadUpdate {
    return { recordingId: "r1", jobId: "job1", ...fields } as DownloadUpdate;
}

describe("start", () => {
    it("queues a download and records its job id", async () => {
        const starting = useDownloadStore.getState().start(song);
        expect(jobs().r1).toMatchObject({ state: "queued", jobId: null, track: song });
        await starting;
        expect(jobs().r1.jobId).toBe("job1");
        expect(invokeCalls("start_download")).toEqual([{ track: song, musicFolder: "/m", sourceUrl: null }]);
    });

    it("passes a YouTube link along", async () => {
        await useDownloadStore.getState().start(song, "https://youtu.be/x");
        expect(invokeCalls("start_download")[0]!.sourceUrl).toBe("https://youtu.be/x");
    });

    it("doesn't start a running job twice, but restarts a failed one", async () => {
        await useDownloadStore.getState().start(song);
        await useDownloadStore.getState().start(song);
        expect(invokeCalls("start_download")).toHaveLength(1);
        useDownloadStore.setState({ jobs: { r1: { ...jobs().r1, state: "failed" } } });
        await useDownloadStore.getState().start(song);
        expect(invokeCalls("start_download")).toHaveLength(2);
    });

    it("needs a music folder", async () => {
        useLibraryStore.setState({ musicFolder: null });
        await useDownloadStore.getState().start(song);
        expect(jobs().r1).toMatchObject({ state: "failed", error: "Choose a music folder first." });
    });

    it("explains a server library that can't be reached", async () => {
        useLibraryStore.setState({ musicFolder: null, source: "server" });
        await useDownloadStore.getState().start(song);
        expect(jobs().r1.error).toContain("The server can't be reached");
    });

    it("downloads to a connected server without a music folder", async () => {
        const { mergeSettings } = await import("../settings");
        mergeSettings({ server: { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" } });
        useLibraryStore.setState({ musicFolder: null, source: "server" });
        sessionMock.state.connected = true;
        sessionMock.state.client = { startDownload: vi.fn(async () => "srv") };
        await useDownloadStore.getState().start(song);
        expect(sessionMock.state.client.startDownload).toHaveBeenCalledWith(song, null);
        expect(jobs().r1).toMatchObject({ state: "queued", jobId: "srv" });
        mergeSettings({ server: null });
    });

    it("shows a failed start", async () => {
        onInvoke("start_download", () => Promise.reject({ kind: "toolMissing", message: "yt-dlp is missing" }));
        await useDownloadStore.getState().start(song);
        expect(jobs().r1).toMatchObject({ state: "failed", error: "yt-dlp is missing" });
    });

    it("doesn't bring back a job that finished before its id arrived", async () => {
        let release!: (id: string) => void;
        onInvoke("start_download", () => new Promise(r => (release = r)));
        const starting = useDownloadStore.getState().start(song);
        await flush();
        useDownloadStore.setState({ jobs: {} });
        release("job1");
        await starting;
        expect(jobs().r1).toBeUndefined();
    });
});

describe("cancel", () => {
    it("cancels a running job in the backend", async () => {
        await useDownloadStore.getState().start(song);
        useDownloadStore.getState().cancel("r1");
        expect(invokeCalls("cancel_download")).toEqual([{ jobId: "job1" }]);
        expect(jobs().r1).toBeDefined();
    });

    it("clears a stopped job, dismissing it in the backend too", async () => {
        await useDownloadStore.getState().start(song);
        useDownloadStore.setState({ jobs: { r1: { ...jobs().r1, state: "needsChoice" } } });
        useDownloadStore.getState().cancel("r1");
        expect(jobs().r1).toBeUndefined();
        expect(invokeCalls("cancel_download")).toEqual([{ jobId: "job1" }]);
    });

    it("clears a job without an id, and ignores unknown ones", () => {
        useDownloadStore.setState({ jobs: { r1: { track: song, jobId: null, state: "queued", progress: null, error: null, candidates: [] } } });
        useDownloadStore.getState().cancel("r1");
        useDownloadStore.getState().cancel("nope");
        expect(jobs()).toEqual({});
        expect(invokeCalls("cancel_download")).toEqual([]);
    });

    it("ignores a failing dismissal", async () => {
        onInvoke("cancel_download", () => Promise.reject("gone"));
        useDownloadStore.setState({ jobs: { r1: { track: song, jobId: "j", state: "failed", progress: null, error: "x", candidates: [] } } });
        useDownloadStore.getState().cancel("r1");
        await flush();
        expect(jobs()).toEqual({});
    });
});

describe("updates", () => {
    beforeEach(async () => {
        await useDownloadStore.getState().start(song);
    });

    it("follows the backend's events", async () => {
        const stop = listenForDownloads();
        await flush();
        emitEvent("download:update", update({ state: "searching" }));
        expect(jobs().r1).toMatchObject({ state: "searching", progress: null });
        emitEvent("download:update", update({ state: "downloading", progress: 0.5 } as never));
        expect(jobs().r1.progress).toBe(0.5);
        emitEvent("download:update", update({ state: "needsChoice", candidates: [{ id: "v" }] } as never));
        expect(jobs().r1).toMatchObject({ state: "needsChoice", candidates: [{ id: "v" }] });
        emitEvent("download:update", update({ state: "failed", error: { kind: "network", message: "lost" } } as never));
        expect(jobs().r1).toMatchObject({ state: "failed", error: "lost" });
        emitEvent("download:update", update({ state: "cancelled" }));
        expect(jobs().r1).toBeUndefined();
        stop();
        await flush();
        emitEvent("download:update", update({ state: "searching" }));
        expect(jobs().r1).toBeUndefined();
    });

    it("adds a finished song to the library and tells listeners first", async () => {
        const done = track({ id: "new", title: "New" });
        const listener = vi.fn(() => expect(jobs().r1).toBeDefined());
        const stop = onDownloadDone(listener);
        listenForDownloads();
        await flush();
        emitEvent("download:update", update({ state: "done", track: done } as never));
        expect(listener).toHaveBeenCalledWith("r1", done);
        expect(useLibraryStore.getState().byId.get("new")).toBe(done);
        expect(jobs().r1).toBeUndefined();
        stop();
    });

    it("ignores updates for jobs it doesn't know", async () => {
        listenForDownloads();
        await flush();
        emitEvent("download:update", update({ recordingId: "other", state: "searching" }));
        expect(jobs().other).toBeUndefined();
    });
});

describe("server updates", () => {
    it("shows downloads started elsewhere and lists finished songs by server uri", () => {
        applyServerDownloadUpdate({ ...update({ recordingId: "r2", jobId: "s1", state: "searching" }), onlineTrack: { recordingId: "r2" } as OnlineTrack });
        expect(jobs().r2).toMatchObject({ state: "searching", jobId: "s1" });
        applyServerDownloadUpdate(update({ recordingId: "r2", state: "done", track: track({ id: "x", uri: "A/x.flac" }) } as never));
        expect(useLibraryStore.getState().byId.get("x")?.uri).toBe("musicserver:x.flac");
        expect(jobs().r2).toBeUndefined();
    });

    it("doesn't add finished or cancelled jobs from elsewhere", () => {
        applyServerDownloadUpdate({ ...update({ recordingId: "r3", state: "cancelled" }), onlineTrack: { recordingId: "r3" } as OnlineTrack });
        applyServerDownloadUpdate(update({ recordingId: "r4", state: "searching" }));
        expect(jobs()).toEqual({});
    });
});
