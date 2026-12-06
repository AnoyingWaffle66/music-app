import type { DownloadUpdate, OnlineTrack, Track } from "@music/shared-types";

const mockLocal = {
    usingServer: true,
    localJobs: new Set<string>(),
    start: jest.fn(async (_track: OnlineTrack, _url: string | null): Promise<string> => "job-1"),
    cancel: jest.fn(async (_jobId: string): Promise<boolean> => true),
    serverDownloads: jest.fn(async (): Promise<unknown[]> => []),
    redownload: jest.fn(async (_track: Track, _url: string): Promise<"phone" | "server"> => "server"),
    cancelRedownload: jest.fn(async (_id: string) => {}),
    downloadListener: null as null | ((update: unknown) => void),
    redownloadListener: null as null | ((update: unknown) => void),
};
jest.mock("./local-online", () => ({
    usingServer: () => mockLocal.usingServer,
    isLocalJob: (id: string) => mockLocal.localJobs.has(id),
    startOnlineDownload: (track: OnlineTrack, url: string | null) => mockLocal.start(track, url),
    cancelOnlineDownload: (id: string) => mockLocal.cancel(id),
    serverDownloads: () => mockLocal.serverDownloads(),
    redownloadSong: (track: Track, url: string) => mockLocal.redownload(track, url),
    cancelSongRedownload: (id: string) => mockLocal.cancelRedownload(id),
    onLocalDownload: (listener: (update: unknown) => void) => (mockLocal.downloadListener = listener),
    onLocalRedownload: (listener: (update: unknown) => void) => (mockLocal.redownloadListener = listener),
}));
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));
jest.mock("../server/session", () => ({
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

import { act, renderHook } from "@testing-library/react-native";
import type { DownloadJob } from "./download-store";
// Required after `mockLocal` exists: the store subscribes to local downloads when loaded.
const store: typeof import("./download-store") = require("./download-store");

const online = (id: string): OnlineTrack => ({
    source: "deezer" as never,
    recordingId: id,
    title: `Song ${id}`,
    artistCredit: "A",
    artists: [],
    disambiguation: null,
    lengthMs: null,
    isrc: null,
    release: null,
    coverUrl: null,
    previewUrl: null,
});
const song = (id: string): Track => ({ id, title: `Track ${id}`, sourceId: "s", uri: `${id}.m4a` });
const jobs = () => store.useDownloads.getState().jobs;
const redownloads = () => store.useDownloads.getState().redownloads;
const job = (id: string, change: Partial<DownloadJob> = {}): DownloadJob => ({
    track: online(id),
    jobId: `job-${id}`,
    state: "queued",
    progress: null,
    error: null,
    candidates: [],
    ...change,
});
const update = (id: string, state: Record<string, unknown>, jobId = `job-${id}`) =>
    ({ jobId, recordingId: id, ...state }) as DownloadUpdate & { onlineTrack?: OnlineTrack };
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    store.useDownloads.setState({ jobs: {}, redownloads: {} });
    mockLocal.usingServer = true;
    mockLocal.localJobs.clear();
    mockLocal.start.mockReset().mockResolvedValue("job-1");
    mockLocal.cancel.mockReset().mockResolvedValue(true);
    mockLocal.serverDownloads.mockReset().mockResolvedValue([]);
    mockLocal.redownload.mockReset().mockResolvedValue("server");
    mockLocal.cancelRedownload.mockReset().mockResolvedValue(undefined);
    mockNotify.mockClear();
});

describe("starting", () => {
    it("shows the song queued at once, then takes the job id", async () => {
        const starting = store.startDownload(online("a"), "http://yt");
        expect(jobs().a).toEqual(job("a", { jobId: null }));
        await starting;
        expect(mockLocal.start).toHaveBeenCalledWith(online("a"), "http://yt");
        expect(jobs().a.jobId).toBe("job-1");
    });

    it("doesn't start a song twice, but restarts a stopped one", async () => {
        store.useDownloads.setState({ jobs: { a: job("a", { state: "downloading" }) } });
        await store.startDownload(online("a"));
        expect(mockLocal.start).not.toHaveBeenCalled();

        store.useDownloads.setState({ jobs: { a: job("a", { state: "failed", error: "x" }) } });
        await store.startDownload(online("a"));
        expect(mockLocal.start).toHaveBeenCalledWith(online("a"), null);
        expect(jobs().a).toEqual(job("a", { jobId: "job-1" }));
    });

    it("leaves a job that finished before its id came back", async () => {
        let resolve!: (id: string) => void;
        mockLocal.start.mockReturnValue(new Promise(r => (resolve = r)));
        const starting = store.startDownload(online("a"));
        store.applyDownloadUpdate(update("a", { state: "downloading", progress: 0.5 }, "job-1"));
        resolve("job-1");
        await starting;
        expect(jobs().a).toMatchObject({ state: "downloading", progress: 0.5 });

        mockLocal.start.mockReturnValue(new Promise(r => (resolve = r)));
        const again = store.startDownload(online("b"));
        store.applyDownloadUpdate(update("b", { state: "done", track: song("b") }));
        resolve("job-2");
        await again;
        expect(jobs().b).toBeUndefined();
    });

    it("shows why it couldn't start", async () => {
        mockLocal.start.mockRejectedValue(new Error("Can't save songs"));
        await store.startDownload(online("a"));
        expect(jobs().a).toEqual(job("a", { jobId: null, state: "failed", error: "Can't save songs" }));
        expect(store.isRestartable(jobs().a)).toBe(true);
        expect(store.isRestartable(job("a", { state: "needsChoice" }))).toBe(true);
        expect(store.isRestartable(job("a"))).toBe(false);
    });
});

describe("cancelling and clearing", () => {
    it("asks the server to cancel a running job; its event removes the row", async () => {
        store.useDownloads.setState({ jobs: { a: job("a", { state: "downloading" }) } });
        store.cancelDownload("a");
        await flush();
        expect(mockLocal.cancel).toHaveBeenCalledWith("job-a");
        expect(jobs().a).toBeDefined();
    });

    it("removes the row when the server had already forgotten the job", async () => {
        mockLocal.cancel.mockResolvedValue(false);
        store.useDownloads.setState({ jobs: { a: job("a") } });
        store.cancelDownload("a");
        await flush();
        expect(jobs().a).toBeUndefined();
    });

    it("says when it couldn't cancel", async () => {
        mockLocal.cancel.mockRejectedValue(new Error("offline"));
        store.useDownloads.setState({ jobs: { a: job("a") } });
        store.cancelDownload("a");
        await flush();
        expect(mockNotify).toHaveBeenCalledWith("Couldn't cancel: offline");
        expect(jobs().a).toBeDefined();
    });

    it("removes stopped rows and ones not yet started, dismissing stopped ones on the server", async () => {
        store.useDownloads.setState({ jobs: { a: job("a", { state: "failed" }), b: job("b", { jobId: null }) } });
        store.cancelDownload("a");
        store.cancelDownload("b");
        store.cancelDownload("missing");
        expect(jobs()).toEqual({});
        await flush();
        expect(mockLocal.cancel.mock.calls).toEqual([["job-a"]]);
    });

    it("ignores a failed dismissal", async () => {
        mockLocal.cancel.mockRejectedValue(new Error("offline"));
        store.useDownloads.setState({ jobs: { a: job("a", { state: "needsChoice" }) } });
        store.cancelDownload("a");
        await flush();
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("clears every stopped row", async () => {
        store.useDownloads.setState({
            jobs: {
                a: job("a", { state: "failed" }),
                b: job("b", { state: "needsChoice", jobId: null }),
                c: job("c", { state: "downloading" }),
            },
        });
        store.clearFailed();
        expect(Object.keys(jobs())).toEqual(["c"]);
        await flush();
        expect(mockLocal.cancel.mock.calls).toEqual([["job-a"]]);
    });
});

describe("progress", () => {
    it("follows a job through its states", () => {
        store.useDownloads.setState({ jobs: { a: job("a", { jobId: null }) } });
        store.applyDownloadUpdate(update("a", { state: "matching" }));
        expect(jobs().a).toEqual(job("a", { state: "matching" }));
        store.applyDownloadUpdate(update("a", { state: "downloading", progress: 0.25 }));
        expect(jobs().a).toEqual(job("a", { state: "downloading", progress: 0.25 }));
        const candidates = [{ url: "u", title: "t", channel: "c", duration: 1, thumbnailUrl: null, score: 1 }];
        store.applyDownloadUpdate(update("a", { state: "needsChoice", candidates }));
        expect(jobs().a).toEqual(job("a", { state: "needsChoice", candidates }));
    });

    it("describes failures", () => {
        const failed = (error?: unknown) => {
            store.useDownloads.setState({ jobs: { a: job("a") } });
            store.applyDownloadUpdate(update("a", { state: "failed", error }));
            return jobs().a.error;
        };
        expect(failed()).toBe("The download failed.");
        expect(failed({ kind: "cancelled" })).toBe("Cancelled.");
        expect(failed({ kind: "superseded" })).toBe("Replaced by a newer download.");
        expect(failed({ kind: "network", message: "No internet" })).toBe("No internet");
    });

    it("tells listeners about finished songs and says so", () => {
        const done = jest.fn();
        const off = store.onDownloadDone(done);
        store.useDownloads.setState({ jobs: { a: job("a") } });
        store.applyDownloadUpdate(update("a", { state: "done", track: song("a") }));
        expect(jobs().a).toBeUndefined();
        expect(mockNotify).toHaveBeenCalledWith("Downloaded “Song a”");
        expect(done).toHaveBeenCalledWith("a", song("a"));

        // One it wasn't showing: no message, but listeners still hear.
        store.applyDownloadUpdate(update("b", { state: "done", track: song("b") }));
        expect(mockNotify).toHaveBeenCalledTimes(1);
        expect(done).toHaveBeenCalledTimes(2);
        off();
        store.applyDownloadUpdate(update("c", { state: "done", track: song("c") }));
        expect(done).toHaveBeenCalledTimes(2);
    });

    it("removes cancelled jobs", () => {
        store.useDownloads.setState({ jobs: { a: job("a") } });
        store.applyDownloadUpdate(update("a", { state: "cancelled" }));
        expect(jobs()).toEqual({});
    });

    it("shows downloads started elsewhere, and ignores unknown ones it can't show", () => {
        store.applyDownloadUpdate({ ...update("x", { state: "preparing" }), onlineTrack: online("x") });
        expect(jobs().x).toEqual(job("x", { state: "preparing" }));
        store.applyDownloadUpdate(update("y", { state: "preparing" }));
        expect(jobs().y).toBeUndefined();
    });

    it("hears the phone's own downloads", () => {
        mockLocal.downloadListener!({ ...update("p", { state: "tagging" }), onlineTrack: online("p") });
        expect(jobs().p.state).toBe("tagging");
        mockLocal.redownloadListener!({ trackId: "t", state: "preparing", title: "T" });
        expect(redownloads().t).toEqual({ trackId: "t", title: "T", phase: "preparing", progress: null });
    });
});

describe("catching up with the server", () => {
    it("drops rows the server no longer has, and takes its latest state", async () => {
        mockLocal.localJobs.add("phone-job");
        store.useDownloads.setState({
            jobs: {
                gone: job("gone"),
                starting: job("starting", { jobId: null }),
                phone: job("phone", { jobId: "phone-job" }),
                waiting: job("waiting"),
            },
        });
        const candidates = [{ url: "u", title: "t", channel: "c", duration: 1, thumbnailUrl: null, score: 1 }];
        mockLocal.serverDownloads.mockResolvedValue([
            update("waiting", { state: "needsChoice", candidates }),
            // Newer than the server's job for these: kept as they are.
            update("starting", { state: "failed", error: { kind: "other", message: "old" } }, "old-1"),
            update("phone", { state: "failed", error: { kind: "other", message: "old" } }, "old-2"),
            // Finished jobs matter only to rows waiting for them.
            update("other", { state: "done", track: song("other") }, "old-3"),
            { ...update("new", { state: "queued" }), onlineTrack: online("new") },
        ]);
        await store.syncServerDownloads();
        expect(Object.keys(jobs()).sort()).toEqual(["new", "phone", "starting", "waiting"]);
        expect(jobs().waiting.state).toBe("needsChoice");
        expect(jobs().starting.state).toBe("queued");
        expect(jobs().phone.state).toBe("queued");
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("finishes a row whose job finished while away", async () => {
        store.useDownloads.setState({ jobs: { a: job("a") } });
        mockLocal.serverDownloads.mockResolvedValue([update("a", { state: "done", track: song("a") })]);
        await store.syncServerDownloads();
        expect(jobs()).toEqual({});
        expect(mockNotify).toHaveBeenCalledWith("Downloaded “Song a”");
    });

    it("does nothing offline or when the list can't be had", async () => {
        store.useDownloads.setState({ jobs: { a: job("a") } });
        mockLocal.usingServer = false;
        await store.syncServerDownloads();
        mockLocal.usingServer = true;
        mockLocal.serverDownloads.mockRejectedValue(new Error("offline"));
        await store.syncServerDownloads();
        expect(jobs().a).toBeDefined();
    });
});

describe("re-downloads", () => {
    it("recognizes YouTube links", () => {
        for (const link of [
            "https://www.youtube.com/watch?v=abc",
            "http://youtube.com/shorts/abc",
            "https://m.youtube.com/watch?v=x",
            "https://music.youtube.com/watch?v=x",
            "https://youtu.be/abc",
        ]) {
            expect(store.YOUTUBE_LINK.test(link)).toBe(true);
        }
        for (const link of ["https://vimeo.com/1", "youtube.com/watch?v=x", "https://youtu.be/", "https://youtu.be/a b"]) {
            expect(store.YOUTUBE_LINK.test(link)).toBe(false);
        }
    });

    it("runs on the server, which says when it's done", async () => {
        await store.redownload(song("t"), "http://yt");
        expect(mockLocal.redownload).toHaveBeenCalledWith(song("t"), "http://yt");
        expect(mockNotify).toHaveBeenCalledWith("Re-downloading “Track t”");
        expect(redownloads().t).toEqual({ trackId: "t", title: "Track t", phase: "preparing", progress: null });

        // Already running: not again.
        await store.redownload(song("t"), "http://yt");
        expect(mockLocal.redownload).toHaveBeenCalledTimes(1);

        store.applyRedownloadDone("t");
        expect(redownloads()).toEqual({});
        expect(mockNotify).toHaveBeenLastCalledWith("Re-downloaded “Track t”");
    });

    it("finishes at once on the phone", async () => {
        mockLocal.redownload.mockResolvedValue("phone");
        await store.redownload(song("t"), "u");
        expect(redownloads()).toEqual({});
        expect(mockNotify).toHaveBeenLastCalledWith("Re-downloaded “Track t”");
    });

    it("says when it couldn't start", async () => {
        mockLocal.redownload.mockRejectedValue(new Error("bad link"));
        await store.redownload(song("t"), "u");
        expect(redownloads()).toEqual({});
        expect(mockNotify).toHaveBeenLastCalledWith("Couldn't re-download: bad link");
    });

    it("ignores a finish for a re-download it wasn't showing", () => {
        store.applyRedownloadDone("nope");
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("cancels, removing the row even when cancelling fails", async () => {
        store.useDownloads.setState({ redownloads: { t: { trackId: "t", title: "T", phase: "downloading", progress: 0.5 } } });
        mockLocal.cancelRedownload.mockRejectedValue(new Error("x"));
        store.cancelRedownload("t");
        await flush();
        expect(mockLocal.cancelRedownload).toHaveBeenCalledWith("t");
        expect(redownloads()).toEqual({});
    });

    it("follows the server's progress events", () => {
        store.applyRedownloadUpdate({ trackId: "t", state: "preparing" });
        expect(redownloads().t).toEqual({ trackId: "t", title: "a song", phase: "preparing", progress: null });
        store.useDownloads.setState({ redownloads: { t: { ...redownloads().t, title: "Mine" } } });
        store.applyRedownloadUpdate({ trackId: "t", state: "downloading", progress: 0.4, title: "Theirs" });
        expect(redownloads().t).toEqual({ trackId: "t", title: "Mine", phase: "downloading", progress: 0.4 });
        store.applyRedownloadUpdate({ trackId: "t", state: "downloading" });
        expect(redownloads().t.progress).toBeNull();
        store.applyRedownloadUpdate({ trackId: "t", state: "tagging" });
        expect(redownloads().t).toMatchObject({ phase: "replacing", progress: 1 });
        store.applyRedownloadUpdate({ trackId: "t", state: "somethingElse" });
        expect(redownloads().t.phase).toBe("replacing");
        store.applyRedownloadUpdate({ trackId: "t", state: "cancelled" });
        expect(redownloads()).toEqual({});
    });

    it("says why a re-download failed", () => {
        store.applyRedownloadUpdate({ trackId: "t", state: "failed", title: "T", error: { kind: "download", message: "Video gone" } });
        expect(mockNotify).toHaveBeenLastCalledWith("Couldn't re-download “T”: Video gone");
        store.applyRedownloadUpdate({ trackId: "u", state: "failed" });
        expect(mockNotify).toHaveBeenLastCalledWith("Couldn't re-download “a song”: it failed");
        expect(redownloads()).toEqual({});
    });
});

it("counts downloads and re-downloads for the badge", async () => {
    const { result } = await renderHook(() => store.useActiveDownloadCount());
    expect(result.current).toBe(0);
    await act(async () =>
        store.useDownloads.setState({
            jobs: { a: job("a"), b: job("b", { state: "failed" }) },
            redownloads: { t: { trackId: "t", title: "T", phase: "preparing", progress: null } },
        }),
    );
    expect(result.current).toBe(3);
});
