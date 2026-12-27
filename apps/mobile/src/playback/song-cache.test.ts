import type { Track } from "@music/shared-types";
import { fs } from "../../test/fake-file-system";
import { ssh } from "../../test/fake-native";
import { useFolder } from "../library/folder";
import { updateSettings } from "../settings";
import { clearCache, ensureSong, isKept, keepSong, keptSongIds, localSong, onSongFilesChanged, releaseKeptSongs, removeAllSongs, songFilePlaces, storageUse, trimCache } from "./song-cache";

const mockClient = {
    trackFileUrl: jest.fn((id: string, copy: string) => `https://srv/tracks/${id}/file?copy=${copy}`),
    authHeaders: jest.fn(() => ({ Authorization: "Bearer t" })),
};
jest.mock("../server/session", () => ({ serverClient: jest.fn(async () => mockClient) }));
jest.mock("../peer/peer-session", () => ({ peerSongBase: jest.fn(async () => "http://10.0.0.2:47821/songs") }));

const song = (id: string, uri = `/music/${id}.m4a`): Track => ({ id, title: id, sourceId: "s", uri });
const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "Home", deviceId: "d" };
const KEPT = "file:///document/songs/";
const CACHED = "file:///cache/songs/";

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** Lets Node report unhandled rejections. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    useFolder.setState({ paths: new Map() });
    updateSettings({ server: null, peer: false, songQuality: "original", cacheLimitMb: 1024 });
});

describe("finding songs on the phone", () => {
    it("prefers the music folder, then kept songs, then the cache, originals first", () => {
        const track = song("a/b?c");
        expect(localSong(track)).toBeNull();
        fs.put(`${CACHED}a_b_c~s.m4a`);
        expect(localSong(track)).toBe(`${CACHED}a_b_c~s.m4a`);
        fs.put(`${CACHED}a_b_c.m4a`);
        expect(localSong(track)).toBe(`${CACHED}a_b_c.m4a`);
        fs.put(`${KEPT}a_b_c~s.m4a`);
        expect(localSong(track)).toBe(`${KEPT}a_b_c~s.m4a`);
        expect(isKept(track)).toBe(true);
        useFolder.setState({ paths: new Map([["a/b?c", "/storage/Music/My Song.m4a"]]) });
        expect(localSong(track)).toBe("file:///storage/Music/My%20Song.m4a");
    });

    it("lists every place a song's file may be, without looking", () => {
        expect(songFilePlaces(song("a"))).toEqual([`${KEPT}a.m4a`, `${CACHED}a.m4a`, `${KEPT}a~s.m4a`, `${CACHED}a~s.m4a`]);
        useFolder.setState({ paths: new Map([["a", "/storage/Music/a.m4a"]]) });
        expect(songFilePlaces(song("a"))).toEqual(["file:///storage/Music/a.m4a"]);
    });

    it("names files after the server's extension, or mp3", () => {
        fs.put(`${CACHED}x.mp3`);
        expect(localSong(song("x", "/no-extension"))).toBe(`${CACHED}x.mp3`);
        expect(isKept(song("x"))).toBe(false);
    });
});

describe("fetching from the server", () => {
    beforeEach(() => updateSettings({ server }));

    it("plays a song while it downloads, and keeps it in the cache", async () => {
        const uri = await ensureSong(song("a"));
        expect(uri).toBe("http://127.0.0.1:9/s");
        expect(ssh.native.downloadSong).toHaveBeenCalledWith("https://srv/tracks/a/file?copy=original", { Authorization: "Bearer t" }, `${CACHED}a.m4a.part`, `${CACHED}a.m4a`);
        expect(ssh.native.songDownloaded).toHaveBeenCalledWith("h1");
    });

    it("plays the file when the download can't be streamed", async () => {
        ssh.native.downloadSong.mockResolvedValueOnce({ handle: "h2", streamUrl: null });
        await expect(ensureSong(song("a"))).resolves.toBe(`${CACHED}a.m4a`);
    });

    it("returns a song on the phone straight away", async () => {
        fs.put(`${KEPT}a.m4a`);
        await expect(ensureSong(song("a"))).resolves.toBe(`${KEPT}a.m4a`);
        await expect(ensureSong(song("a"), { ahead: true })).resolves.toBe(`${KEPT}a.m4a`);
        expect(ssh.native.downloadSong).not.toHaveBeenCalled();
    });

    it("fetches smaller copies when asked to", async () => {
        updateSettings({ songQuality: "small" });
        await expect(ensureSong(song("a"), { ahead: true })).resolves.toBe(`${CACHED}a~s.m4a`);
        expect(ssh.native.downloadSong).toHaveBeenCalledWith("https://srv/tracks/a/file?copy=small", expect.anything(), `${CACHED}a~s.m4a.part`, `${CACHED}a~s.m4a`);
    });

    it("fetches songs ahead one at a time, sharing a fetch already running", async () => {
        const finish: (() => void)[] = [];
        ssh.native.songDownloaded.mockImplementation(() => new Promise<void>(resolve => finish.push(resolve)));
        const a1 = ensureSong(song("a"), { ahead: true });
        const a2 = ensureSong(song("a"), { ahead: true });
        const b = ensureSong(song("b"), { ahead: true });
        await flush();
        expect(ssh.native.downloadSong).toHaveBeenCalledTimes(1);
        finish[0]();
        await expect(a1).resolves.toBe(`${CACHED}a.m4a`);
        await expect(a2).resolves.toBe(`${CACHED}a.m4a`);
        await flush();
        expect(ssh.native.downloadSong).toHaveBeenCalledTimes(2);
        finish[1]();
        await expect(b).resolves.toBe(`${CACHED}b.m4a`);
        ssh.native.songDownloaded.mockImplementation(async () => {});
    });

    it("finds a song that arrived while it waited its turn", async () => {
        let release!: () => void;
        ssh.native.songDownloaded.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
        void ensureSong(song("first"), { ahead: true });
        const later = ensureSong(song("b"), { ahead: true });
        await flush();
        fs.put(`${KEPT}b.m4a`);
        release();
        await expect(later).resolves.toBe(`${KEPT}b.m4a`);
        expect(ssh.native.downloadSong).toHaveBeenCalledTimes(1);
    });

    it("replaces a leftover part file before downloading", async () => {
        fs.put(`${CACHED}a.m4a.part`, "half");
        await ensureSong(song("a"));
        expect(fs.files.has(`${CACHED}a.m4a.part`)).toBe(false);
    });

    it("fails when the server refuses a streamed download", async () => {
        ssh.native.downloadSong.mockRejectedValueOnce(new Error("403"));
        await expect(ensureSong(song("a"))).rejects.toThrow("403");
    });
});

describe("fetching from another device", () => {
    beforeEach(() => updateSettings({ peer: true }));

    it("asks the device that has it, without a server", async () => {
        let asked = "";
        fs.download = async url => ((asked = url), "x");
        await expect(ensureSong(song("a"))).resolves.toBe(`${CACHED}a.m4a`);
        expect(asked).toBe("http://10.0.0.2:47821/songs/a.m4a");
        expect(ssh.native.downloadSong).not.toHaveBeenCalled();
    });

    it("throws away an empty or failed download", async () => {
        fs.download = async () => "";
        await expect(ensureSong(song("a"))).rejects.toThrow("Got an empty file for a");
        expect([...fs.files.keys()]).toEqual([]);
        fs.download = async () => {
            throw new Error("offline");
        };
        await expect(ensureSong(song("a"))).rejects.toThrow("offline");
        expect([...fs.files.keys()]).toEqual([]);
    });

    it("handles every promise a failed fetch ahead leaves behind", async () => {
        const realRace = Promise.race.bind(Promise);
        const races: { handled: boolean }[] = [];
        jest.spyOn(Promise, "race").mockImplementation(((values: Promise<unknown>[]) => {
            const promise = realRace(values);
            const record = { handled: false };
            races.push(record);
            const then = promise.then.bind(promise);
            // Handled quietly here, so the run goes on; only the app's own handlers count.
            then(undefined, () => {});
            promise.then = ((...args: Parameters<typeof then>) => ((record.handled = true), then(...args))) as typeof promise.then;
            return promise;
        }) as typeof Promise.race);
        fs.download = async () => {
            throw new Error("offline");
        };
        await expect(ensureSong(song("a"), { ahead: true })).rejects.toThrow("offline");
        await settle();
        expect(races.length).toBeGreaterThan(0);
        expect(races.every(r => r.handled)).toBe(true);
    });

    it("replaces a stale copy and a leftover part file", async () => {
        fs.put(`${CACHED}a.m4a.part`, "half");
        fs.download = async () => "whole";
        await ensureSong(song("a"), { ahead: true });
        expect(fs.files.get(`${CACHED}a.m4a`)?.content).toBe("whole");
        expect(fs.files.has(`${CACHED}a.m4a.part`)).toBe(false);
    });
});

describe("keeping songs for offline playlists", () => {
    beforeEach(() => updateSettings({ server }));

    it("moves a cached song into the kept ones, or downloads it with progress", async () => {
        fs.put(`${CACHED}a~s.m4a`);
        await keepSong(song("a"));
        expect(fs.files.has(`${KEPT}a~s.m4a`)).toBe(true);
        expect(fs.files.has(`${CACHED}a~s.m4a`)).toBe(false);

        const progress = jest.fn();
        fs.download = async () => "abcd";
        await keepSong(song("b"), progress);
        expect(fs.files.get(`${KEPT}b.m4a`)?.content).toBe("abcd");
        expect(progress).toHaveBeenCalledWith(1);
        expect(keptSongIds()).toEqual(new Set(["a", "b"]));

        // Kept already, or in the music folder: nothing to do.
        await keepSong(song("b"));
        useFolder.setState({ paths: new Map([["c", "/m/c.m4a"]]) });
        await keepSong(song("c"));
        expect(fs.files.has(`${KEPT}c.m4a`)).toBe(false);
    });

    it("tells listeners when songs' files move or go", async () => {
        const listener = jest.fn();
        const stop = onSongFilesChanged(listener);
        fs.put(`${CACHED}a.m4a`);
        await keepSong(song("a"));
        expect(listener).toHaveBeenCalledTimes(1);
        releaseKeptSongs(new Set(["a"]));
        expect(listener).toHaveBeenCalledTimes(1);
        releaseKeptSongs(new Set());
        expect(listener).toHaveBeenCalledTimes(2);
        updateSettings({ cacheLimitMb: 0 });
        await trimCache();
        expect(listener).toHaveBeenCalledTimes(3);
        stop();
        clearCache();
        expect(listener).toHaveBeenCalledTimes(3);
    });

    it("skips a song kept while it waited", async () => {
        let release!: () => void;
        fs.download = () => new Promise(resolve => (release = () => resolve("x")));
        const first = keepSong(song("a"));
        const second = keepSong(song("b"));
        await flush();
        fs.put(`${KEPT}b.m4a`, "already");
        release();
        await first;
        await second;
        expect(fs.files.get(`${KEPT}b.m4a`)?.content).toBe("already");
    });

    it("lets go of songs no longer wanted, into the cache", () => {
        expect(keptSongIds()).toEqual(new Set());
        releaseKeptSongs(new Set());
        fs.put(`${KEPT}a.m4a`);
        fs.put(`${KEPT}b.m4a`);
        fs.put(`${KEPT}c.m4a`, "dup");
        fs.put(`${CACHED}c.m4a`, "cached");
        fs.put(`${KEPT}d.m4a.part`);
        fs.dirs.add(`${KEPT}sub/`);
        expect(keptSongIds()).toEqual(new Set(["a", "b", "c"]));
        releaseKeptSongs(new Set(["a"]));
        expect([...fs.files.keys()].sort()).toEqual([`${CACHED}b.m4a`, `${CACHED}c.m4a`, `${CACHED}d.m4a.part`, `${KEPT}a.m4a`]);
        expect(fs.files.get(`${CACHED}c.m4a`)?.content).toBe("cached");
    });

    it("deletes a song it can't move", () => {
        fs.put(`${KEPT}a.m4a`);
        const moveSync = jest.spyOn(require("../../test/fake-file-system").FakeFile.prototype, "moveSync").mockImplementation(() => {
            throw new Error("busy");
        });
        releaseKeptSongs(new Set());
        expect(fs.files.size).toBe(0);
        moveSync.mockRestore();
    });
});

describe("the cache", () => {
    it("removes the oldest songs above the limit, never one being fetched", async () => {
        updateSettings({ server, cacheLimitMb: 0 });
        fs.put(`${CACHED}old.m4a`, "1", 1);
        fs.put(`${CACHED}new.m4a`, "22", 3);
        fs.put(`${CACHED}x.m4a.part`, "3", 2);
        let release!: () => void;
        ssh.native.songDownloaded.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
        const fetching = ensureSong(song("busy"), { ahead: true });
        await flush();
        fs.put(`${CACHED}busy.m4a`, "55", 0);
        await trimCache();
        expect([...fs.files.keys()].sort()).toEqual([`${CACHED}busy.m4a`, `${CACHED}x.m4a.part`]);
        release();
        await fetching;
    });

    it("keeps everything under the limit", async () => {
        fs.put(`${CACHED}a.m4a`, "1");
        await trimCache();
        expect(fs.files.size).toBe(1);
        fs.dirs.delete(CACHED);
        fs.files.clear();
        await trimCache();
    });

    it("reports what's stored, and clears it", async () => {
        expect(storageUse()).toEqual({ keptBytes: 0, keptFiles: 0, cachedBytes: 0, cachedFiles: 0 });
        fs.put(`${KEPT}a.m4a`, "123");
        fs.put(`${CACHED}b.m4a`, "12");
        fs.put(`${CACHED}c.m4a`, "1");
        expect(storageUse()).toEqual({ keptBytes: 3, keptFiles: 1, cachedBytes: 3, cachedFiles: 2 });
        clearCache();
        expect(storageUse().cachedFiles).toBe(0);
        expect(storageUse().keptFiles).toBe(1);
        removeAllSongs();
        expect(fs.files.size).toBe(0);
        removeAllSongs();
    });

    it("doesn't clear a song being fetched", async () => {
        updateSettings({ server });
        let release!: () => void;
        ssh.native.songDownloaded.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
        const fetching = ensureSong(song("busy"), { ahead: true });
        await flush();
        fs.put(`${CACHED}busy.m4a`);
        clearCache();
        expect(fs.files.has(`${CACHED}busy.m4a`)).toBe(true);
        release();
        await fetching;
    });
});
