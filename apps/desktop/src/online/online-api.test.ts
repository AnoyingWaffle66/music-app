import { ApiError } from "@music/api-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { sessionMock } from "../test/session-mock";
import { invokeCalls, onInvoke } from "../test/tauri";
import {
    cancelDownload,
    describeOnlineError,
    downloaderStatus,
    isOnlineError,
    onlineMatch,
    onlinePreviewUrl,
    onlineSearch,
    startDownload,
    YOUTUBE_LINK,
} from "./online-api";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
const track = { recordingId: "r" } as never;

beforeEach(() => {
    sessionMock.reset();
    mergeSettings({ server: null });
});

describe("in this app", () => {
    it("runs each call through Tauri", async () => {
        onInvoke("online_search", [{ recordingId: "r" }]);
        onInvoke("online_match", null);
        onInvoke("online_preview_url", "https://p");
        onInvoke("start_download", "job1");
        onInvoke("cancel_download", true);
        onInvoke("downloader_status", { ready: true });
        expect(await onlineSearch("abba")).toEqual([{ recordingId: "r" }]);
        expect(await onlineMatch("T", "A", "ISRC", 1000)).toBeNull();
        expect(await onlinePreviewUrl("r")).toBe("https://p");
        expect(await startDownload(track, "/m")).toBe("job1");
        expect(await cancelDownload("job1")).toBe(true);
        expect(await downloaderStatus()).toEqual({ ready: true });
        expect(invokeCalls("online_match")).toEqual([{ title: "T", artist: "A", isrc: "ISRC", lengthMs: 1000 }]);
        expect(invokeCalls("start_download")).toEqual([{ track, musicFolder: "/m", sourceUrl: null }]);
    });

    it("uses this app when the server isn't connected", async () => {
        mergeSettings({ server });
        onInvoke("online_search", []);
        await onlineSearch("x");
        expect(invokeCalls("online_search")).toHaveLength(1);
    });
});

describe("on the server", () => {
    beforeEach(() => {
        mergeSettings({ server });
        sessionMock.state.connected = true;
        sessionMock.state.client = {
            onlineSearch: vi.fn(async () => []),
            onlineMatch: vi.fn(async () => null),
            onlinePreviewUrl: vi.fn(async () => "u"),
            startDownload: vi.fn(async () => "srv-job"),
            cancelDownload: vi.fn(async () => true),
            tools: vi.fn(async () => ({ ready: false })),
        };
    });

    it("runs each call on the server", async () => {
        await onlineSearch("q");
        await onlineMatch("T", "A", null, null);
        expect(await onlinePreviewUrl("r")).toBe("u");
        expect(await startDownload(track, null, "https://youtu.be/x")).toBe("srv-job");
        await cancelDownload("j");
        await downloaderStatus();
        const c = sessionMock.state.client;
        expect(c.onlineSearch).toHaveBeenCalledWith("q", null);
        expect(c.startDownload).toHaveBeenCalledWith(track, "https://youtu.be/x");
        expect(c.tools).toHaveBeenCalled();
        expect(invokeCalls("online_search")).toEqual([]);
    });

    it("turns server errors into online errors", async () => {
        sessionMock.state.client.onlineSearch.mockRejectedValueOnce(new ApiError("online", "No results", undefined, 502, { kind: "other", message: "none" }));
        await expect(onlineSearch("q")).rejects.toEqual({ kind: "other", message: "none" });
        sessionMock.state.client.onlineSearch.mockRejectedValueOnce(new ApiError("network", "down"));
        await expect(onlineSearch("q")).rejects.toEqual({ kind: "network", message: "down" });
        sessionMock.state.client.onlineSearch.mockRejectedValueOnce(new TypeError("bug"));
        await expect(onlineSearch("q")).rejects.toThrow("bug");
    });
});

describe("picking a source", () => {
    it("asks this app for that source's results", async () => {
        onInvoke("online_search", [{ recordingId: "m", source: "musicbrainz" }]);
        await expect(onlineSearch("q", "musicbrainz")).resolves.toEqual([{ recordingId: "m", source: "musicbrainz" }]);
        expect(invokeCalls("online_search")).toEqual([{ query: "q", source: "musicbrainz" }]);
    });

    it("says when this app answered from another source (an older backend)", async () => {
        onInvoke("online_search", [{ recordingId: "d", source: "deezer" }]);
        await expect(onlineSearch("q", "musicbrainz")).rejects.toEqual({
            kind: "other",
            message: "This app can't search MusicBrainz yet. Restart it, then try again.",
        });
    });

    it("says when the server is too old to search the picked source", async () => {
        mergeSettings({ server });
        sessionMock.state.connected = true;
        sessionMock.state.client = { onlineSearch: vi.fn(async () => [{ recordingId: "m", source: "musicbrainz" }]) };
        await expect(onlineSearch("q", "deezer")).rejects.toEqual({
            kind: "other",
            message: "The server can't search Deezer yet. Update it, then try again.",
        });
        expect(sessionMock.state.client.onlineSearch).toHaveBeenCalledWith("q", "deezer");
        // Without a pick, whatever it answers is fine.
        await expect(onlineSearch("q")).resolves.toHaveLength(1);
    });
});

describe("errors", () => {
    it("recognizes and describes online errors", () => {
        expect(isOnlineError({ kind: "x" })).toBe(true);
        expect(isOnlineError("x")).toBe(false);
        expect(isOnlineError(null)).toBe(false);
        expect(describeOnlineError({ kind: "superseded" })).toBe("Search replaced by a newer one.");
        expect(describeOnlineError({ kind: "cancelled" })).toBe("Cancelled.");
        expect(describeOnlineError({ kind: "network", message: "offline" })).toBe("offline");
        expect(describeOnlineError("plain")).toBe("plain");
    });

    it("loosely recognizes YouTube links", () => {
        expect(YOUTUBE_LINK.test("https://www.youtube.com/watch?v=x")).toBe(true);
        expect(YOUTUBE_LINK.test("https://youtu.be/x")).toBe(true);
        expect(YOUTUBE_LINK.test("https://music.youtube.com/watch?v=x")).toBe(true);
        expect(YOUTUBE_LINK.test("https://vimeo.com/x")).toBe(false);
    });
});
