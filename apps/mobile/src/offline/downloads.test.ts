import type { Track } from "@music/shared-types";

const mockCache = {
    kept: new Set<string>(),
    keep: jest.fn(async (track: Track): Promise<void> => void mockCache.kept.add(track.id)),
    release: jest.fn((wanted: Set<string>) => {
        for (const id of [...mockCache.kept]) if (!wanted.has(id)) mockCache.kept.delete(id);
    }),
};
jest.mock("../playback/song-cache", () => ({
    keepSong: (track: Track) => mockCache.keep(track),
    keptSongIds: () => new Set(mockCache.kept),
    releaseKeptSongs: (wanted: Set<string>) => mockCache.release(wanted),
}));
const mockState = {
    collections: { status: "ready", playlists: [] as { id: string; entries: { trackId: string }[] }[], likedTracks: [] as { trackId: string }[] },
    byId: new Map<string, Track>(),
    status: "online",
    peer: false,
    peerOnline: false,
};
jest.mock("../library/collections-store", () => ({ useCollections: { getState: () => mockState.collections } }));
jest.mock("../library/library-store", () => ({ useLibrary: { getState: () => ({ byId: mockState.byId }) } }));
jest.mock("../server/session", () => ({ useSession: { getState: () => ({ status: { kind: mockState.status } }) } }));
jest.mock("../peer/peer-session", () => ({ isPeerMode: () => mockState.peer, peerOnline: () => mockState.peerOnline }));

import { settings, updateSettings } from "../settings";
// Required after `mockCache` exists: the store reads the kept songs when loaded.
const offline: typeof import("./downloads") = require("./downloads");

const song = (id: string): Track => ({ id, title: `Song ${id}`, sourceId: "s", uri: `${id}.m4a` });
const kept = () => [...offline.useOffline.getState().kept].sort();

beforeEach(() => {
    mockCache.kept.clear();
    mockCache.keep.mockClear();
    mockCache.release.mockClear();
    mockState.collections = {
        status: "ready",
        playlists: [
            { id: "p1", entries: [{ trackId: "a" }, { trackId: "b" }] },
            { id: "p2", entries: [{ trackId: "c" }] },
        ],
        likedTracks: [{ trackId: "d" }],
    };
    mockState.byId = new Map(["a", "b", "c", "d", "e"].map(id => [id, song(id)]));
    mockState.status = "online";
    mockState.peer = false;
    mockState.peerOnline = false;
    updateSettings({ downloadedPlaylists: [], keptSongs: [] });
    offline.useOffline.setState({ kept: new Set(), progress: null });
    jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it("fetches the songs of downloaded playlists, Liked Songs and kept songs, one at a time", async () => {
    updateSettings({ downloadedPlaylists: ["p1", offline.LIKED_DOWNLOAD_ID], keptSongs: ["e", "unknown"] });
    const progress: unknown[] = [];
    const unsubscribe = offline.useOffline.subscribe(s => progress.push(s.progress));
    await offline.syncDownloads();
    unsubscribe();
    expect(mockCache.keep.mock.calls.map(c => c[0].id).sort()).toEqual(["a", "b", "d", "e"]);
    expect(kept()).toEqual(["a", "b", "d", "e"]);
    expect(progress.filter(Boolean)[0]).toEqual({ done: 0, total: 4 });
    expect(progress).toContainEqual({ done: 4, total: 4 });
    expect(offline.useOffline.getState().progress).toBeNull();
});

it("lets go of songs no longer wanted, and fetches nothing already kept", async () => {
    mockCache.kept.add("a");
    mockCache.kept.add("c");
    updateSettings({ downloadedPlaylists: ["p1"] });
    await offline.syncDownloads();
    expect(mockCache.release).toHaveBeenCalledWith(new Set(["a", "b"]));
    expect(mockCache.keep.mock.calls.map(c => c[0].id)).toEqual(["b"]);
    expect(kept()).toEqual(["a", "b"]);
});

it("waits for the playlists, or it would let every song go", async () => {
    mockState.collections.status = "loading";
    mockCache.kept.add("a");
    await offline.syncDownloads();
    expect(mockCache.release).not.toHaveBeenCalled();
});

it("only lets go while it can't fetch", async () => {
    mockState.status = "offline";
    updateSettings({ downloadedPlaylists: ["p1"] });
    await offline.syncDownloads();
    expect(mockCache.release).toHaveBeenCalled();
    expect(mockCache.keep).not.toHaveBeenCalled();
});

it("fetches from other devices in peer mode while one is online", async () => {
    mockState.status = "none";
    mockState.peer = true;
    updateSettings({ downloadedPlaylists: ["p2"] });
    await offline.syncDownloads();
    expect(mockCache.keep).not.toHaveBeenCalled();
    mockState.peerOnline = true;
    await offline.syncDownloads();
    expect(mockCache.keep.mock.calls.map(c => c[0].id)).toEqual(["c"]);
});

it("carries on past songs that fail", async () => {
    updateSettings({ downloadedPlaylists: ["p1"] });
    mockCache.keep.mockRejectedValueOnce(new Error("offline"));
    await offline.syncDownloads();
    expect(console.warn).toHaveBeenCalledWith("Couldn't download “Song a”: Error: offline");
    expect(kept()).toEqual(["b"]);
});

it("stops when the connection goes", async () => {
    updateSettings({ downloadedPlaylists: ["p1"] });
    mockCache.keep.mockImplementationOnce(async track => {
        mockCache.kept.add(track.id);
        mockState.status = "offline";
    });
    await offline.syncDownloads();
    expect(mockCache.keep).toHaveBeenCalledTimes(1);
});

it("starts over with the new wishes when asked during a run", async () => {
    updateSettings({ downloadedPlaylists: ["p1"] });
    let release!: () => void;
    mockCache.keep.mockImplementationOnce(
        track =>
            new Promise<void>(resolve => {
                release = () => {
                    mockCache.kept.add(track.id);
                    resolve();
                };
            }),
    );
    const first = offline.syncDownloads();
    await new Promise(resolve => setTimeout(resolve, 0));
    updateSettings({ downloadedPlaylists: ["p1", "p2"] });
    expect(offline.syncDownloads()).toBe(first);
    release();
    await first;
    // The run stopped after "a" and started over: "b" and "c" next.
    expect(mockCache.keep.mock.calls.map(c => c[0].id)).toEqual(["a", "b", "c"]);
    expect(kept()).toEqual(["a", "b", "c"]);
});

it("toggles playlists and songs, syncing each time", async () => {
    expect(offline.isDownloaded("p2")).toBe(false);
    offline.toggleDownload("p2");
    expect(offline.isDownloaded("p2")).toBe(true);
    await offline.syncDownloads();
    expect(kept()).toEqual(["c"]);
    offline.toggleDownload("p2");
    expect(settings().downloadedPlaylists).toEqual([]);

    offline.toggleKeepSong("e");
    expect(settings().keptSongs).toEqual(["e"]);
    offline.toggleKeepSong("e");
    expect(settings().keptSongs).toEqual([]);
    await offline.syncDownloads();
    expect(kept()).toEqual([]);
});
