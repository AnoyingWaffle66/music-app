import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError, isLocalNetworkUrl, normalizeServerUrl } from "./index";

const BASE = "http://server:4600";

const track = { id: "t1", title: "Song", uri: "a/b.mp3", sourceId: "server", duration: 3, extra: "kept" };
const playlist = {
    id: "p1",
    ownerId: "server",
    name: "Mix",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    entries: [{ entryId: "e1", trackId: "t1", addedAt: "2026-01-01" }],
};
const likes = [{ trackId: "t1", likedAt: "2026-01-01" }];
const status = { libraryPath: "/m", scanning: false, trackCount: 1, scannedAt: null, error: null };
const device = { id: "d1", name: "Phone", createdAt: 1, lastSeenAt: 2, current: true };
const deleted = { ...track, deletedAt: "2026-01-02", inTrash: true };
const info = {
    serverId: "s",
    name: "Home",
    version: "0.13.0",
    startedAt: 1,
    uptimeSeconds: 2,
    libraryPath: null,
    freeSpaceBytes: null,
    trackCount: null,
    defaultTrashPath: "/trash",
    boot: { listen: "127.0.0.1:4600", dataDir: "/d", databasePath: "/d/db", configPath: null, behindProxy: false },
};

let fetchMock: ReturnType<typeof vi.fn>;

function respond(body: unknown, init: { status?: number; raw?: string } = {}) {
    const text = init.raw ?? (body === undefined ? "" : JSON.stringify(body));
    fetchMock.mockResolvedValueOnce(new Response(text, { status: init.status ?? 200 }));
}

function lastCall() {
    const [url, options] = fetchMock.mock.calls.at(-1)!;
    return {
        url: url as string,
        method: options.method as string,
        headers: options.headers as Record<string, string>,
        body: options.body === undefined ? undefined : JSON.parse(options.body as string),
    };
}

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("normalizeServerUrl", () => {
    it.each([
        ["192.168.1.10:4600", "http://192.168.1.10:4600"],
        ["  music.example.com/ ", "http://music.example.com"],
        ["https://host/music//", "https://host/music"],
        ["HTTP://Host:80/", "http://host"],
    ])("turns %j into %j", (input, expected) => {
        expect(normalizeServerUrl(input)).toBe(expected);
    });

    it.each(["", "   ", "ftp://host", "http://", "http://exa mple.com"])("rejects %j", input => {
        expect(normalizeServerUrl(input)).toBeNull();
    });
});

describe("isLocalNetworkUrl", () => {
    it.each([
        "http://localhost:1",
        "http://nas.local",
        "http://box.lan",
        "http://x.home.arpa",
        "http://10.0.0.1",
        "http://127.0.0.1",
        "http://192.168.0.2",
        "http://172.16.0.1",
        "http://172.31.255.1",
        "http://169.254.1.1",
        "http://100.64.0.1",
        "http://100.127.1.1",
        "http://[::1]:4600",
        "http://[fd12:3456::1]",
        "http://[fe80::1]",
    ])("treats %s as local", url => {
        expect(isLocalNetworkUrl(url)).toBe(true);
    });

    it.each(["http://8.8.8.8", "http://172.32.0.1", "http://100.128.0.1", "https://example.com", "http://[2001:db8::1]", "not a url"])(
        "treats %s as public",
        url => {
            expect(isLocalNetworkUrl(url)).toBe(false);
        }
    );
});

describe("requests", () => {
    it("signs requests with the token and sends JSON bodies", async () => {
        const client = new ApiClient({ baseUrl: `${BASE}//`, token: "tok" });
        respond(playlist);
        await client.renamePlaylist("p 1", "New");
        expect(lastCall()).toEqual({
            url: `${BASE}/api/playlists/p%201`,
            method: "PATCH",
            headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
            body: { name: "New" },
        });
    });

    it("sends no auth header without a token", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond({ service: "music-server", version: "1", serverId: "s", name: "n" });
        await client.health();
        expect(lastCall().headers).toEqual({});
        expect(lastCall().body).toBeUndefined();
    });

    it("reports a network failure", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        fetchMock.mockRejectedValueOnce(new TypeError("down"));
        await expect(client.info()).rejects.toMatchObject({ kind: "network", message: expect.stringContaining("Couldn't reach") });
    });

    it("reports a timeout", async () => {
        vi.useFakeTimers();
        const client = new ApiClient({ baseUrl: BASE, timeoutMs: 50 });
        fetchMock.mockImplementationOnce(
            (_url: string, options: RequestInit) =>
                new Promise((_, reject) => options.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
        );
        const pending = client.info();
        const assertion = expect(pending).rejects.toMatchObject({ kind: "network", message: "The server didn't answer in time." });
        await vi.advanceTimersByTimeAsync(60);
        await assertion;
    });

    it("rejects a body that isn't JSON", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond(undefined, { raw: "<html>", status: 200 });
        await expect(client.info()).rejects.toMatchObject({ kind: "badResponse", status: 200 });
    });

    it("rejects a body of the wrong shape", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond({ nope: true });
        await expect(client.info()).rejects.toMatchObject({ kind: "badResponse", message: expect.stringContaining("up to date") });
    });

    it("turns server errors into ApiErrors", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond({ error: { kind: "invalid", message: "Bad name", field: "name" } }, { status: 400 });
        const error = await client.createPlaylist("").catch(e => e);
        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ name: "ApiError", kind: "invalid", message: "Bad name", field: "name", status: 400 });
        expect(error.online).toBeUndefined();
    });

    it("maps unknown error kinds to internal", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond({ error: { kind: "weird", message: "?" } }, { status: 500 });
        await expect(client.info()).rejects.toMatchObject({ kind: "internal" });
    });

    it("carries online and Spotify error details", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond({ error: { kind: "online", message: "No match", online: { kind: "noResults" } } }, { status: 502 });
        await expect(client.onlineSearch("x")).rejects.toMatchObject({
            kind: "online",
            online: { kind: "noResults", message: "No match" },
        });
        respond({ error: { kind: "spotify", message: "Expired", spotify: { kind: "auth", message: "token" } } }, { status: 502 });
        await expect(client.spotifyStatus()).rejects.toMatchObject({ spotify: { kind: "auth", message: "token" } });
    });

    it("explains error responses without an error body", async () => {
        const client = new ApiClient({ baseUrl: BASE });
        respond(undefined, { status: 404 });
        await expect(client.info()).rejects.toMatchObject({ kind: "badResponse", status: 404 });
        respond({ other: 1 }, { status: 503 });
        await expect(client.info()).rejects.toMatchObject({ kind: "internal", message: "The server failed (HTTP 503)." });
    });
});

describe("endpoints", () => {
    const client = new ApiClient({ baseUrl: BASE, token: "t" });

    type Case = [string, (c: ApiClient) => Promise<unknown>, string, string, unknown, unknown, unknown?];
    const cases: Case[] = [
        ["pair", c => c.pair("123", "Phone"), "POST", "/api/pair", { code: "123", deviceName: "Phone" }, { deviceId: "d", token: "x", serverId: "s", serverName: "n" }],
        ["info", c => c.info(), "GET", "/api/info", undefined, info],
        ["devices", c => c.devices(), "GET", "/api/devices", undefined, [device], [device]],
        ["renameCurrentDevice", c => c.renameCurrentDevice("P"), "PATCH", "/api/devices/current", { name: "P" }, device, device],
        ["removeDevice", c => c.removeDevice("d/1"), "DELETE", "/api/devices/d%2F1", undefined, undefined, undefined],
        ["retire", c => c.retire(), "POST", "/api/server/retire", undefined, undefined, undefined],
        ["createPairingCode", c => c.createPairingCode(), "POST", "/api/pairing-codes", undefined, { code: "1", expiresAt: 2 }],
        ["settings", c => c.settings(), "GET", "/api/settings", undefined, { spotifyClientId: null }],
        ["updateSettings", c => c.updateSettings({ spotifyClientId: "x" }), "PATCH", "/api/settings", { spotifyClientId: "x" }, { spotifyClientId: "x" }],
        ["library", c => c.library(), "GET", "/api/library", undefined, { status, tracks: [track] }, { status, tracks: [track] }],
        ["libraryStatus", c => c.libraryStatus(), "GET", "/api/library/status", undefined, status],
        ["scanLibrary", c => c.scanLibrary(), "POST", "/api/library/scan", undefined, status],
        ["collections", c => c.collections(), "GET", "/api/collections", undefined, { playlists: [playlist], likes }],
        ["playlists", c => c.playlists(), "GET", "/api/playlists", undefined, [playlist]],
        ["createPlaylist", c => c.createPlaylist("Mix", "d", "p1"), "POST", "/api/playlists", { name: "Mix", description: "d", id: "p1" }, playlist],
        ["deletePlaylist", c => c.deletePlaylist("p1"), "DELETE", "/api/playlists/p1", undefined, undefined, undefined],
        ["addTracks", c => c.addTracks("p1", ["t1"]), "POST", "/api/playlists/p1/entries", { trackIds: ["t1"] }, playlist],
        ["removeEntry", c => c.removeEntry("p1", "e1"), "DELETE", "/api/playlists/p1/entries/e1", undefined, playlist],
        ["moveEntry", c => c.moveEntry("p1", "e1", 2), "PUT", "/api/playlists/p1/entries/e1/position", { toIndex: 2 }, playlist],
        ["importPlaylists", c => c.importPlaylists([playlist]), "POST", "/api/playlists/import", { playlists: [playlist] }, { imported: 1, skipped: 0 }],
        ["likes", c => c.likes(), "GET", "/api/likes", undefined, likes],
        ["setLiked true", c => c.setLiked("t1", true), "PUT", "/api/likes/t1", undefined, likes],
        ["setLiked false", c => c.setLiked("t1", false), "DELETE", "/api/likes/t1", undefined, likes],
        ["setLikedAt", c => c.setLikedAt("t1", "x"), "PUT", "/api/likes/t1/liked-at", { likedAt: "x" }, likes],
        ["importLikes", c => c.importLikes(likes), "POST", "/api/likes/import", { likes }, likes],
        ["replaceTrackIds", c => c.replaceTrackIds(new Map([["a", "b"]])), "POST", "/api/track-ids/replace", { changes: { a: "b" } }, { changed: true }, true],
        ["deleteTrack", c => c.deleteTrack("t1"), "DELETE", "/api/tracks/t1", undefined, deleted],
        ["deletedSongs", c => c.deletedSongs(), "GET", "/api/deleted-songs", undefined, [deleted]],
        ["forgetDeletedSong", c => c.forgetDeletedSong("t1"), "DELETE", "/api/deleted-songs/t1", undefined, undefined, undefined],
        ["importDeletedSongs", c => c.importDeletedSongs([track]), "POST", "/api/deleted-songs/import", { songs: [track] }, { added: 1 }],
        ["restoreDeletedSong", c => c.restoreDeletedSong("t1"), "POST", "/api/deleted-songs/t1/restore", undefined, track],
        ["onlineSearch", c => c.onlineSearch("a b"), "GET", "/api/online/search?q=a%20b", undefined, [{ recordingId: "r" }]],
        ["onlineMatch", c => c.onlineMatch("T", "A", null, 100), "POST", "/api/online/match", { title: "T", artist: "A", isrc: null, lengthMs: 100 }, null, null],
        ["onlinePreviewUrl", c => c.onlinePreviewUrl("r 1"), "GET", "/api/online/preview?recordingId=r%201", undefined, { url: "u" }, "u"],
        ["tools", c => c.tools(), "GET", "/api/online/tools", undefined, { ready: true }],
        ["trackLyrics", c => c.trackLyrics("t1"), "GET", "/api/tracks/t1/lyrics", undefined, { status: "found", lrc: "[00:01.00] hi" }],
        ["trackLyrics refresh", c => c.trackLyrics("t1", true), "POST", "/api/tracks/t1/lyrics/refresh", undefined, { status: "none" }],
        ["updateTools", c => c.updateTools(), "POST", "/api/online/tools/update", undefined, { ready: true }],
        ["startDownload", c => c.startDownload({ recordingId: "r" } as never, null), "POST", "/api/downloads", { track: { recordingId: "r" }, sourceUrl: null }, { jobId: "j" }, "j"],
        ["downloads", c => c.downloads(), "GET", "/api/downloads", undefined, [{ jobId: "j" }]],
        ["downloadsPaused", c => c.downloadsPaused(), "GET", "/api/downloads/paused", undefined, { paused: true }, true],
        ["setDownloadsPaused", c => c.setDownloadsPaused(false), "PUT", "/api/downloads/paused", { paused: false }, { paused: false }, undefined],
        ["cancelDownload", c => c.cancelDownload("j"), "DELETE", "/api/downloads/j", undefined, undefined, true],
        ["redownload", c => c.redownload("t1", "u"), "POST", "/api/tracks/t1/redownload", { url: "u" }, undefined, undefined],
        ["cancelRedownload", c => c.cancelRedownload("t1"), "DELETE", "/api/tracks/t1/redownload", undefined, undefined, true],
        ["spotifyStatus", c => c.spotifyStatus(), "GET", "/api/spotify", undefined, { connected: false }],
        ["connectSpotify", c => c.connectSpotify({ clientId: "c", refreshToken: "r" }), "POST", "/api/spotify/session", { clientId: "c", refreshToken: "r" }, { id: "u" }],
        ["disconnectSpotify", c => c.disconnectSpotify(), "DELETE", "/api/spotify/session", undefined, undefined, undefined],
        ["spotifyLibrary", c => c.spotifyLibrary(), "GET", "/api/spotify/library", undefined, { likedCount: 3 }],
        ["importState", c => c.importState(), "GET", "/api/spotify/import", undefined, { items: [{ spotify: { spotifyId: "s" }, status: "queued" }], fetching: null }],
        ["startImport", c => c.startImport({ liked: true, playlists: [] }), "POST", "/api/spotify/import", { liked: true, playlists: [] }, { inLibrary: 1, queued: 2 }],
        ["retryImportItem", c => c.retryImportItem("s"), "POST", "/api/spotify/import/items/s/retry", undefined, undefined, undefined],
        ["chooseImportMatch", c => c.chooseImportMatch("s", { recordingId: "r" } as never), "POST", "/api/spotify/import/items/s/choice", { recordingId: "r" }, undefined, undefined],
        ["skipImportItem", c => c.skipImportItem("s"), "DELETE", "/api/spotify/import/items/s", undefined, undefined, undefined],
        ["clearFinishedImports", c => c.clearFinishedImports(), "POST", "/api/spotify/import/clear-finished", undefined, undefined, undefined],
        ["cancelAllImports", c => c.cancelAllImports(), "POST", "/api/spotify/import/cancel-all", undefined, undefined, undefined],
        ["reportPlayback", c => c.reportPlayback({ trackId: null } as never), "PUT", "/api/playback", { trackId: null }, undefined, undefined],
        ["devicePlayback", c => c.devicePlayback(), "GET", "/api/playback", undefined, [{ deviceId: "d", deviceName: "n", current: true, online: true, state: null, updatedAt: null }]],
        ["sendCommand", c => c.sendCommand("d", { kind: "seek", position: 3 }), "POST", "/api/devices/d/commands", { kind: "seek", position: 3 }, undefined, undefined],
        ["recordPlay", c => c.recordPlay("t1"), "POST", "/api/history", { trackId: "t1" }, undefined, undefined],
        ["history", c => c.history(), "GET", "/api/history?limit=100", undefined, [{ trackId: "t1", playedAt: "x", deviceName: null }]],
        ["history limit", c => c.history(5), "GET", "/api/history?limit=5", undefined, []],
    ];

    it.each(cases)("%s", async (_, call, method, path, body, response, ...rest) => {
        respond(response);
        // A seventh value, even undefined, is the expected result; else the response.
        await expect(call(client)).resolves.toEqual(rest.length > 0 ? rest[0] : response);
        expect(lastCall()).toMatchObject({ url: `${BASE}${path}`, method, body });
    });

    it("cancelling a finished download or re-download reports false", async () => {
        respond({ error: { kind: "notFound", message: "gone" } }, { status: 404 });
        await expect(client.cancelDownload("j")).resolves.toBe(false);
        respond({ error: { kind: "notFound", message: "gone" } }, { status: 404 });
        await expect(client.cancelRedownload("t")).resolves.toBe(false);
    });

    it("cancelling still throws other errors", async () => {
        respond({ error: { kind: "internal", message: "x" } }, { status: 500 });
        await expect(client.cancelDownload("j")).rejects.toMatchObject({ kind: "internal" });
        respond({ error: { kind: "internal", message: "x" } }, { status: 500 });
        await expect(client.cancelRedownload("t")).rejects.toMatchObject({ kind: "internal" });
    });
});

describe("urls and headers", () => {
    it("builds file, artwork, upload and event urls", () => {
        const client = new ApiClient({ baseUrl: "https://host/music", token: "tok" });
        expect(client.trackFileUrl("a b")).toBe("https://host/music/api/tracks/a%20b/file");
        expect(client.trackFileUrl("a", "small")).toBe("https://host/music/api/tracks/a/file?quality=small");
        expect(client.artworkUrl("a")).toBe("https://host/music/api/tracks/a/artwork");
        expect(client.artworkUrl("a", 200.2)).toBe("https://host/music/api/tracks/a/artwork?size=201");
        expect(client.libraryUploadUrl("x/y z.mp3")).toBe("https://host/music/api/library/files?path=x%2Fy%20z.mp3");
        expect(client.eventsUrl()).toBe("wss://host/music/api/events");
        expect(client.authHeaders()).toEqual({ Authorization: "Bearer tok" });
        expect(client.deviceToken).toBe("tok");
    });

    it("has no auth headers or token without pairing", () => {
        const client = new ApiClient({ baseUrl: "http://h" });
        expect(client.authHeaders()).toEqual({});
        expect(client.deviceToken).toBeNull();
        expect(client.eventsUrl()).toBe("ws://h/api/events");
    });
});
