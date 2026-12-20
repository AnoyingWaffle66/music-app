import type { OnlineTrack, Track } from "@music/shared-types";

const mockClient = {
    onlineSearch: jest.fn(async (_q: string) => [] as OnlineTrack[]),
    onlinePreviewUrl: jest.fn(async (_id: string) => "http://srv/preview"),
    startDownload: jest.fn(async (..._args: unknown[]) => "server-job"),
    downloads: jest.fn(async () => [] as unknown[]),
    cancelDownload: jest.fn(async (_id: string) => true),
    redownload: jest.fn(async (..._args: unknown[]) => {}),
    cancelRedownload: jest.fn(async (_id: string) => {}),
};
const mockSession = { status: { kind: "online" } as { kind: string } };
jest.mock("../server/session", () => ({
    serverClient: jest.fn(async () => mockClient),
    useSession: { getState: () => mockSession },
}));
const mockReplaceTrackId = jest.fn(async (..._args: unknown[]) => {});
jest.mock("../library/collections-store", () => ({ replaceTrackId: (...args: unknown[]) => mockReplaceTrackId(...args) }));
const mockRescan = jest.fn(async () => {});
/** The folder the user confirms (folder.test.ts tests the asking). */
const mockConfirm = jest.fn(async (): Promise<string> => "/storage/Music");
jest.mock("../library/folder", () => ({
    ...jest.requireActual("../library/folder"),
    confirmMusicFolder: () => mockConfirm(),
}));
jest.mock("../library/library-store", () => ({ rescanFolder: () => mockRescan() }));

const SERVER = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
const online = (id: string): OnlineTrack => ({
    source: "deezer" as never,
    recordingId: id,
    title: id,
    artistCredit: "A",
    artists: [],
    disambiguation: null,
    lengthMs: null,
    isrc: null,
    release: null,
    coverUrl: null,
    previewUrl: null,
});
const song = (id: string, uri: string): Track => ({ id, title: id, sourceId: "s", uri });

let lo: typeof import("./local-online");
let core: typeof import("../../test/fake-native").core;
let updateSettings: typeof import("../settings").updateSettings;
let useFolder: typeof import("../library/folder").useFolder;
let storage: typeof import("../platform/storage");

function load(server = true) {
    jest.resetModules();
    core = require("../../test/fake-native").core;
    core.reset();
    ({ updateSettings } = require("../settings"));
    updateSettings({ server: server ? SERVER : null, musicFolder: "/storage/Music" });
    ({ useFolder } = require("../library/folder"));
    storage = require("../platform/storage");
    lo = require("./local-online");
}

beforeEach(() => {
    jest.clearAllMocks();
    mockConfirm.mockReset().mockResolvedValue("/storage/Music");
    mockSession.status = { kind: "online" };
    mockClient.cancelDownload.mockResolvedValue(true);
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

describe("where it runs", () => {
    it("uses the server while it's joined and online", () => {
        load();
        expect(lo.usingServer()).toBe(true);
        mockSession.status = { kind: "offline" };
        expect(lo.usingServer()).toBe(false);
        load(false);
        mockSession.status = { kind: "online" };
        expect(lo.usingServer()).toBe(false);
    });

    it("searches and previews on the server, or on the phone", async () => {
        load();
        mockClient.onlineSearch.mockResolvedValue([online("srv")]);
        await expect(lo.onlineSearch("q", null)).resolves.toEqual([online("srv")]);
        expect(mockClient.onlineSearch).toHaveBeenCalledWith("q", null);
        await expect(lo.onlinePreviewUrl("r")).resolves.toBe("http://srv/preview");

        load(false);
        core.handle("search", ({ query, source }) => [{ ...online(`phone-${query}`), source: source ?? "deezer" }]);
        core.handle("previewUrl", ({ recordingId }) => `http://phone/${recordingId}`);
        await expect(lo.onlineSearch("q", null)).resolves.toEqual([online("phone-q")]);
        await expect(lo.onlineSearch("q", "musicbrainz")).resolves.toEqual([{ ...online("phone-q"), source: "musicbrainz" }]);
        expect(core.callsOf("search").at(-1)).toEqual({ query: "q", source: "musicbrainz" });
        await expect(lo.onlinePreviewUrl("r")).resolves.toBe("http://phone/r");
    });

    it("says when the server or this build answered from another source than the one picked", async () => {
        load();
        mockClient.onlineSearch.mockResolvedValue([online("srv")]);
        await expect(lo.onlineSearch("q", "musicbrainz")).rejects.toMatchObject({
            message: "The server can't search MusicBrainz yet. Update it, then try again.",
            kind: "other",
        });
        load(false);
        core.handle("search", () => [{ ...online("x"), source: "musicbrainz" }]);
        await expect(lo.onlineSearch("q", "deezer")).rejects.toMatchObject({
            message: "This app can't search Deezer yet. Update it, then try again.",
        });
    });

    it("matches a song on the phone", async () => {
        load();
        core.handle("match", args => online(`${args.title}-${args.artist}-${args.isrc}-${args.lengthMs}`));
        await expect(lo.onlineMatch("T", "A", "I", 100)).resolves.toEqual(online("T-A-I-100"));
    });
});

describe("downloads", () => {
    it("starts on the server, and lists its jobs", async () => {
        load();
        await expect(lo.startOnlineDownload(online("r"), "http://yt")).resolves.toBe("server-job");
        expect(mockClient.startDownload).toHaveBeenCalledWith(online("r"), "http://yt");
        expect(lo.isLocalJob("server-job")).toBe(false);
        mockClient.downloads.mockResolvedValue([{ jobId: "j" }]);
        await expect(lo.serverDownloads()).resolves.toEqual([{ jobId: "j" }]);
    });

    it("starts on the phone into the music folder", async () => {
        load(false);
        core.handle("startDownload", () => "phone-job");
        await expect(lo.startOnlineDownload(online("r"), null)).resolves.toBe("phone-job");
        expect(core.callsOf("startDownload")).toEqual([{ track: online("r"), musicFolder: "/storage/Music", sourceUrl: null }]);
        expect(lo.isLocalJob("phone-job")).toBe(true);
    });

    it("saves into the folder the user confirms, scanning it first when it's a new one", async () => {
        load(false);
        updateSettings({ musicFolder: null });
        mockConfirm.mockImplementation(async () => {
            updateSettings({ musicFolder: "/storage/emulated/0/Music" });
            return "/storage/emulated/0/Music";
        });
        core.handle("startDownload", () => "j");
        await lo.startOnlineDownload(online("r"), null);
        expect(core.callsOf("startDownload")[0].musicFolder).toBe("/storage/emulated/0/Music");
        // The songs already there are known before this one lands.
        expect(mockRescan).toHaveBeenCalledTimes(1);
        await lo.startOnlineDownload(online("r2"), null);
        expect(mockRescan).toHaveBeenCalledTimes(1);
    });

    it("won't start without a folder to save in", async () => {
        load(false);
        mockConfirm.mockRejectedValue(new Error("No folder was chosen for your songs, so nothing was saved."));
        await expect(lo.startOnlineDownload(online("r"), null)).rejects.toThrow("No folder was chosen");
        expect(core.callsOf("startDownload")).toEqual([]);
    });

    it("cancels on the phone first, then on the server", async () => {
        load();
        core.handle("cancelDownload", ({ jobId }) => jobId === "phone");
        await expect(lo.cancelOnlineDownload("phone")).resolves.toBe(true);
        expect(mockClient.cancelDownload).not.toHaveBeenCalled();
        await expect(lo.cancelOnlineDownload("srv")).resolves.toBe(true);
        expect(mockClient.cancelDownload).toHaveBeenCalledWith("srv");
    });

    it("cancels on the phone only while offline, even when music-core fails", async () => {
        load(false);
        core.handle("cancelDownload", () => {
            throw "no";
        });
        await expect(lo.cancelOnlineDownload("x")).resolves.toBe(false);
        expect(mockClient.cancelDownload).not.toHaveBeenCalled();
    });
});

describe("re-downloads", () => {
    it("runs on the server for a song only it has", async () => {
        load();
        await expect(lo.redownloadSong(song("t", "Album/t.m4a"), "http://yt")).resolves.toBe("server");
        expect(mockClient.redownload).toHaveBeenCalledWith("t", "http://yt");
    });

    it("runs on the server for its own copy of a song the folder also has", async () => {
        load();
        useFolder.setState({ paths: new Map([["t", "/storage/Music/t.m4a"]]) });
        await expect(lo.redownloadSong(song("t", "Album/t.m4a"), "u")).resolves.toBe("server");
    });

    it("replaces a song in the music folder on the phone, and moves playlists to its new id", async () => {
        load(false);
        useFolder.setState({ paths: new Map([["old", "/storage/Music/t.m4a"]]) });
        core.handle("redownloadPrepare", () => null);
        core.handle("redownloadCommit", () => ({ track: song("new", "/storage/Music/t.m4a"), oldId: "old" }));
        await expect(lo.redownloadSong(song("old", "/storage/Music/t.m4a"), "http://yt")).resolves.toBe("phone");
        expect(core.callsOf("redownloadPrepare")).toEqual([
            { trackId: "old", path: "/storage/Music/t.m4a", url: "http://yt", musicFolder: "/storage/Music" },
        ]);
        expect(mockReplaceTrackId).toHaveBeenCalledWith("old", "new");
        expect(core.native.scanFiles).toHaveBeenCalledWith(["/storage/Music/t.m4a"]);
        expect(mockRescan).toHaveBeenCalled();
    });

    it("keeps playlists as they are when the id didn't change, and carries on when the media scan fails", async () => {
        load();
        useFolder.setState({ paths: new Map([["t", "/storage/Music/t.m4a"]]) });
        core.handle("redownloadPrepare", () => null);
        core.handle("redownloadCommit", () => ({ track: song("t", "/storage/Music/t.m4a"), oldId: "t" }));
        core.native.scanFiles.mockRejectedValueOnce(new Error("no"));
        // A folder song (absolute path) while on the server still runs on the phone.
        await expect(lo.redownloadSong(song("t", "/storage/Music/t.m4a"), "u")).resolves.toBe("phone");
        expect(mockReplaceTrackId).not.toHaveBeenCalled();
        expect(mockRescan).toHaveBeenCalled();
    });

    it("cancels on the phone, else on the server", async () => {
        load();
        core.handle("cancelRedownload", ({ trackId }) => trackId === "phone");
        await lo.cancelSongRedownload("phone");
        expect(mockClient.cancelRedownload).not.toHaveBeenCalled();
        await lo.cancelSongRedownload("srv");
        expect(mockClient.cancelRedownload).toHaveBeenCalledWith("srv");

        load(false);
        core.handle("cancelRedownload", () => {
            throw "x";
        });
        await lo.cancelSongRedownload("x");
        expect(mockClient.cancelRedownload).toHaveBeenCalledTimes(1);
    });
});

describe("starting", () => {
    it("passes on the phone's download progress and adds finished songs to the library", async () => {
        // Starting schedules the yt-dlp update.
        jest.useFakeTimers();
        load(false);
        lo.startOnline();
        lo.startOnline();
        const downloads = jest.fn();
        const redownloads = jest.fn();
        const offDownloads = lo.onLocalDownload(downloads);
        lo.onLocalRedownload(redownloads);

        core.emit("onDownload", { jobId: "j", recordingId: "r", state: "queued" });
        expect(downloads).toHaveBeenCalledTimes(1);
        expect(lo.isLocalJob("j")).toBe(true);

        core.emit("onDownload", { jobId: "j", recordingId: "r", state: "done", track: song("t", "/storage/Music/t.m4a") });
        await jest.advanceTimersByTimeAsync(0);
        expect(core.native.scanFiles).toHaveBeenCalledWith(["/storage/Music/t.m4a"]);
        expect(mockRescan).toHaveBeenCalledTimes(1);

        core.native.scanFiles.mockRejectedValueOnce(new Error("no"));
        core.emit("onDownload", { jobId: "j2", recordingId: "r", state: "done", track: song("t", "/x") });
        await jest.advanceTimersByTimeAsync(0);
        expect(mockRescan).toHaveBeenCalledTimes(2);

        core.emit("onRedownload", { trackId: "t", state: "preparing" });
        expect(redownloads).toHaveBeenCalledWith({ trackId: "t", state: "preparing" });

        offDownloads();
        core.emit("onDownload", { jobId: "j3", recordingId: "r", state: "queued" });
        expect(downloads).toHaveBeenCalledTimes(3);
        // Listening once, however often it's started.
        expect(core.listenerCount("onDownload")).toBe(1);
    });

    it("updates yt-dlp at most once a day, a little after starting", async () => {
        jest.useFakeTimers({ now: 10 * 86_400_000 });
        load(false);
        lo.startOnline();
        await jest.advanceTimersByTimeAsync(9_999);
        expect(core.native.updateYtDlp).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(core.native.updateYtDlp).toHaveBeenCalledTimes(1);
        expect(storage.readJson("music-ytdlp-updated", 0)).toBe(10 * 86_400_000 + 10_000);

        // Started again within the day: no update.
        load(false);
        storage.writeJson("music-ytdlp-updated", Date.now() - 1000);
        lo.startOnline();
        await jest.advanceTimersByTimeAsync(10_000);
        expect(core.native.updateYtDlp).not.toHaveBeenCalled();
    });

    it("tries again next time when the update fails", async () => {
        jest.useFakeTimers({ now: 10 * 86_400_000 });
        load(false);
        jest.spyOn(console, "warn").mockImplementation(() => {});
        core.native.updateYtDlp.mockRejectedValueOnce(new Error("offline"));
        lo.startOnline();
        await jest.advanceTimersByTimeAsync(10_000);
        expect(console.warn).toHaveBeenCalledWith("Couldn't update yt-dlp: Error: offline");
        expect(storage.readJson("music-ytdlp-updated", 0)).toBe(0);
    });
});
