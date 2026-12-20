import type { OnlineTrack, SpotifyPlaylist, SpotifyTrack, Track } from "@music/shared-types";
import type { ImportItem, ImportStatus } from "./import-store";

type Entry = { entryId: string; trackId: string };
type Playlist = { id: string; name: string; entries: Entry[] };

/** Stand-ins for everything the import store talks to; the stores are made fresh with each load. */
const mock = {
    onServer: false,
    paused: false,
    resume: null as null | (() => void),
    downloadDone: null as null | ((recordingId: string, track: Track) => void),
    startDownload: jest.fn(async (_track: OnlineTrack) => {}),
    match: jest.fn(async (_track: SpotifyTrack): Promise<OnlineTrack | null> => null),
    spotifyTracks: jest.fn(async (_source: unknown): Promise<SpotifyTrack[]> => []),
    client: {
        importState: jest.fn(async () => ({ items: [] as unknown[], fetching: null as string | null })),
        startImport: jest.fn(async (_selection: unknown) => ({ inLibrary: 1, queued: 2 })),
        retryImportItem: jest.fn(async (_id: string) => {}),
        chooseImportMatch: jest.fn(async (_id: string, _online: unknown) => {}),
        skipImportItem: jest.fn(async (_id: string) => {}),
        clearFinishedImports: jest.fn(async () => {}),
        cancelAllImports: jest.fn(async () => {}),
    },
    notify: jest.fn(),
    /** The folder the user confirms (folder.test.ts tests the asking), and folder scans. */
    confirm: jest.fn(async (): Promise<string> => "/storage/Music"),
    scanned: 0,
    likes: [] as { trackId: string; likedAt: string }[],
    moves: [] as [string, string, number][],
    nextEntry: 0,
    createFails: false,
};

jest.mock("../library/collections-store", () => {
    const { create } = jest.requireActual("zustand");
    const useCollections = create(() => ({ playlists: [] as Playlist[] }));
    const update = (id: string, change: (p: Playlist) => Playlist) =>
        useCollections.setState((s: { playlists: Playlist[] }) => ({ playlists: s.playlists.map(p => (p.id === id ? change(p) : p)) }));
    const find = (id: string) => (useCollections.getState() as { playlists: Playlist[] }).playlists.find(p => p.id === id) ?? null;
    return {
        useCollections,
        createPlaylist: async (name: string) => {
            if (mock.createFails) return null;
            const playlist = { id: `pl-${name}`, name, entries: [] };
            useCollections.setState((s: { playlists: Playlist[] }) => ({ playlists: [...s.playlists, playlist] }));
            return playlist;
        },
        appendToPlaylist: async (id: string, trackIds: string[]) => {
            if (!find(id)) return null;
            update(id, p => ({ ...p, entries: [...p.entries, ...trackIds.map(trackId => ({ entryId: `e${++mock.nextEntry}`, trackId }))] }));
            return find(id);
        },
        movePlaylistEntry: async (id: string, entryId: string, index: number) => {
            mock.moves.push([id, entryId, index]);
            update(id, p => {
                const entries = p.entries.filter(e => e.entryId !== entryId);
                entries.splice(index, 0, p.entries.find(e => e.entryId === entryId)!);
                return { ...p, entries };
            });
        },
        likeTracks: async (likes: { trackId: string; likedAt: string }[]) => void mock.likes.push(...likes),
    };
});
jest.mock("../library/library-store", () => {
    const { create } = jest.requireActual("zustand");
    return {
        useLibrary: create(() => ({ tracks: [] as Track[], status: "ready" })),
        scanFolderNow: async () => void mock.scanned++,
    };
});
jest.mock("../library/folder", () => ({ confirmMusicFolder: () => mock.confirm() }));
jest.mock("../online/download-pause", () => ({
    localDownloadsPaused: () => mock.paused,
    onLocalResume: (listener: () => void) => (mock.resume = listener),
}));
jest.mock("../online/download-store", () => {
    const { create } = jest.requireActual("zustand");
    return {
        onDownloadDone: (listener: (recordingId: string, track: Track) => void) => (mock.downloadDone = listener),
        startDownload: (track: OnlineTrack) => mock.startDownload(track),
        useDownloads: create(() => ({ jobs: {} as Record<string, unknown> })),
    };
});
jest.mock("../online/online-search", () => ({
    describeOnlineError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
jest.mock("../server/session", () => ({
    serverClient: async () => mock.client,
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mock.notify(message) }));
jest.mock("./spotify-api", () => ({
    onlineMatch: (track: SpotifyTrack) => mock.match(track),
    spotifyOnServer: () => mock.onServer,
    spotifyTracks: (source: unknown) => mock.spotifyTracks(source),
}));

const spotify = (id: string, change: Partial<SpotifyTrack> = {}): SpotifyTrack => ({
    spotifyId: id,
    title: `Title ${id}`,
    artists: [`Artist ${id}`],
    album: null,
    durationMs: 200_000,
    isrc: null,
    addedAt: null,
    ...change,
});
const online = (id: string): OnlineTrack => ({
    source: "deezer" as never,
    recordingId: `rec-${id}`,
    title: `Title ${id}`,
    artistCredit: `Artist ${id}`,
    artists: [{ name: `Artist ${id}` } as never],
    disambiguation: null,
    lengthMs: 200_000,
    isrc: null,
    release: null,
    coverUrl: null,
    previewUrl: null,
});
const libraryTrack = (id: string, change: Partial<Track> = {}): Track => ({
    id: `t-${id}`,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    duration: 200,
    sourceId: "local",
    uri: `/m/${id}.m4a`,
    ...change,
});
const playlist = (id: string, name = `Spotify ${id}`): SpotifyPlaylist => ({ id, name, ownerName: null, imageUrl: null, trackCount: null, importable: true });

let store: typeof import("./import-store");
let useCollections: { getState: () => { playlists: Playlist[] }; setState: (s: unknown) => void };
let useLibrary: { getState: () => { tracks: Track[]; status: string }; setState: (s: unknown) => void };
let useDownloads: { getState: () => { jobs: Record<string, unknown> }; setState: (s: unknown) => void };
let storage: typeof import("../platform/storage");

/** A fresh module graph: the store keeps its queue loop's state in module variables. */
function load({ onServer = false, saved }: { onServer?: boolean; saved?: unknown } = {}) {
    jest.resetModules();
    mock.onServer = onServer;
    storage = require("../platform/storage");
    if (saved !== undefined) storage.writeJson("music-player-spotify-import", saved);
    useCollections = require("../library/collections-store").useCollections;
    useLibrary = require("../library/library-store").useLibrary;
    useDownloads = require("../online/download-store").useDownloads;
    store = require("./import-store");
}

const items = () => store.useImports.getState().items;
const status = (id: string) => items()[id]?.status;
const flush = async (times = 5) => {
    for (let i = 0; i < times; i++) await new Promise(resolve => setTimeout(resolve, 0));
};
const entries = (playlistId: string) => useCollections.getState().playlists.find(p => p.id === playlistId)!.entries.map(e => e.trackId);

beforeEach(() => {
    mock.paused = false;
    mock.likes = [];
    mock.moves = [];
    mock.nextEntry = 0;
    mock.createFails = false;
    mock.notify.mockClear();
    mock.confirm.mockReset().mockResolvedValue("/storage/Music");
    mock.scanned = 0;
    mock.startDownload.mockReset().mockResolvedValue(undefined);
    mock.match.mockReset().mockResolvedValue(null);
    mock.spotifyTracks.mockReset().mockResolvedValue([]);
    Object.values(mock.client).forEach(fn => fn.mockClear());
    mock.client.importState.mockResolvedValue({ items: [], fetching: null });
});

describe("coreTitle", () => {
    it("drops remaster suffixes and featured artists, keeping versions", () => {
        load();
        expect(store.coreTitle("Song - Remastered 2011")).toBe("Song");
        expect(store.coreTitle("Song - Live at Wembley")).toBe("Song - Live at Wembley");
        expect(store.coreTitle("Song (feat. Someone)")).toBe("Song");
        expect(store.coreTitle("Song [Explicit]")).toBe("Song");
        expect(store.coreTitle("Song (Acoustic)")).toBe("Song (Acoustic)");
        expect(store.coreTitle("(feat. X)")).toBe("(feat. X)");
        expect(store.coreTitle("- Remastered")).toBe("- Remastered");
    });
});

describe("the phone's own imports", () => {
    it("fills playlists and likes with songs already in the library, and queues the rest", async () => {
        load();
        useLibrary.setState({
            tracks: [libraryTrack("a"), libraryTrack("b", { title: "Title b" }), libraryTrack("l1")],
        });
        mock.spotifyTracks.mockImplementation(async source =>
            (source as { kind: string }).kind === "liked"
                ? [spotify("l1", { addedAt: "2024-01-01T00:00:00.000Z" }), spotify("l2"), spotify("missing")]
                : [spotify("a"), spotify("missing"), spotify("b", { title: "Title b - Remastered 2009" }), spotify("a")],
        );
        jest.spyOn(Date, "now").mockReturnValue(Date.UTC(2025, 0, 1));
        const fetching: (string | null)[] = [];
        store.useImports.subscribe(s => fetching.push(s.fetching));

        const summary = await store.importFromSpotify({ liked: true, playlists: [playlist("p1", "Road trip")] });

        expect(summary).toEqual({ inLibrary: 4, queued: 2 });
        expect(fetching.filter((f, i) => f !== fetching[i - 1])).toEqual(["Road trip", "Liked Songs", null]);
        expect(entries("pl-Road trip")).toEqual(["t-a", "t-b", "t-a"]);
        expect(mock.likes).toEqual([{ trackId: "t-l1", likedAt: "2024-01-01T00:00:00.000Z" }]);
        // The song missing from both is queued once, for both.
        expect(items().missing.targets).toEqual([
            { kind: "playlist", playlistId: "pl-Road trip", position: 1 },
            { kind: "liked", likedAt: new Date(Date.UTC(2025, 0, 1) - 2000).toISOString() },
        ]);
        expect(items().l2.targets).toEqual([{ kind: "liked", likedAt: new Date(Date.UTC(2025, 0, 1) - 1000).toISOString() }]);
        jest.restoreAllMocks();
    });

    it("confirms the folder and scans it before reading the library, so songs already there aren't downloaded again", async () => {
        load();
        const order: string[] = [];
        mock.confirm.mockImplementation(async () => {
            order.push("confirm");
            return "/storage/Music";
        });
        mock.spotifyTracks.mockImplementation(async () => {
            order.push(`tracks after ${mock.scanned} scan`);
            return [];
        });
        await store.importFromSpotify({ liked: true, playlists: [] });
        expect(order).toEqual(["confirm", "tracks after 1 scan"]);
    });

    it("imports nothing without a folder to save in", async () => {
        load();
        mock.confirm.mockRejectedValue(new Error("No folder was chosen for your songs, so nothing was saved."));
        await expect(store.importFromSpotify({ liked: true, playlists: [playlist("p1")] })).rejects.toThrow("No folder was chosen");
        expect(mock.spotifyTracks).not.toHaveBeenCalled();
        expect(useCollections.getState().playlists).toEqual([]);
    });

    it("pauses the queue when the folder isn't confirmed, asking once per run", async () => {
        load({ saved: { version: 1, items: [{ spotify: spotify("x"), status: "pending", online: null, error: null }, { spotify: spotify("y"), status: "pending", online: null, error: null }] } });
        mock.confirm.mockRejectedValue(new Error("No folder was chosen for your songs, so nothing was saved."));
        store.resumeImports();
        await flush();
        expect(mock.confirm).toHaveBeenCalledTimes(1);
        expect(mock.notify).toHaveBeenCalledWith("Spotify import paused: No folder was chosen for your songs, so nothing was saved.");
        expect(mock.match).not.toHaveBeenCalled();
        expect([status("x"), status("y")]).toEqual(["pending", "pending"]);

        // Retrying asks again, and carries on once confirmed.
        mock.confirm.mockRejectedValueOnce("plain refusal");
        await store.retryItem("x");
        await flush();
        expect(mock.notify).toHaveBeenLastCalledWith("Spotify import paused: plain refusal");
        mock.confirm.mockResolvedValue("/storage/Music");
        mock.match.mockResolvedValue(null);
        await store.retryItem("x");
        await flush();
        expect(mock.match).toHaveBeenCalledTimes(2);
    });

    it("scans a newly confirmed folder before matching", async () => {
        load({ saved: { version: 1, items: [{ spotify: spotify("x"), status: "pending", online: null, error: null }] } });
        mock.confirm.mockImplementation(async () => {
            require("../settings").updateSettings({ musicFolder: "/storage/New" });
            return "/storage/New";
        });
        store.resumeImports();
        await flush();
        expect(mock.scanned).toBe(1);
        expect(mock.match).toHaveBeenCalled();
    });

    it("matches queued songs online and downloads them, one at a time", async () => {
        load();
        mock.spotifyTracks.mockResolvedValue([spotify("x"), spotify("y")]);
        mock.match.mockImplementation(async track => online(track.spotifyId));
        await store.importFromSpotify({ liked: false, playlists: [playlist("p1")] });
        await flush();
        expect(mock.startDownload.mock.calls.map(c => c[0].recordingId)).toEqual(["rec-x", "rec-y"]);
        expect(status("x")).toBe("downloading");
        expect(items().x.online).toEqual(online("x"));

        // Each lands in its playlist at its Spotify position, whatever order they finish in.
        mock.downloadDone!("rec-y", libraryTrack("y"));
        await flush();
        mock.downloadDone!("rec-x", libraryTrack("x"));
        await flush();
        expect(entries("pl-Spotify p1")).toEqual(["t-x", "t-y"]);
        expect(status("x")).toBe("done");
        expect(mock.moves).toEqual([["pl-Spotify p1", "e2", 0]]);
    });

    it("leaves songs the user added where they are", async () => {
        load();
        mock.spotifyTracks.mockResolvedValue([spotify("x")]);
        mock.match.mockResolvedValue(online("x"));
        await store.importFromSpotify({ liked: false, playlists: [playlist("p1")] });
        await flush();
        // The user adds a song by hand meanwhile.
        const { appendToPlaylist } = require("../library/collections-store");
        await appendToPlaylist("pl-Spotify p1", ["mine"]);
        mock.downloadDone!("rec-x", libraryTrack("x"));
        await flush();
        expect(entries("pl-Spotify p1")).toEqual(["mine", "t-x"]);
        expect(mock.moves).toEqual([]);
    });

    it("likes downloaded songs with their Spotify date", async () => {
        load();
        mock.spotifyTracks.mockResolvedValue([spotify("x", { addedAt: "2020-05-05T00:00:00.000Z" })]);
        mock.match.mockResolvedValue(online("x"));
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush();
        mock.downloadDone!("rec-x", libraryTrack("x"));
        await flush();
        expect(mock.likes).toEqual([{ trackId: "t-x", likedAt: "2020-05-05T00:00:00.000Z" }]);
        // A finish for a song already placed changes nothing.
        mock.downloadDone!("rec-x", libraryTrack("x"));
        await flush();
        expect(mock.likes).toHaveLength(1);
    });

    it("places a match already in the library without downloading", async () => {
        load();
        // Spotify's name doesn't find it; the online match does.
        useLibrary.setState({ tracks: [libraryTrack("x")] });
        mock.spotifyTracks.mockResolvedValue([spotify("x", { title: "Other name" })]);
        mock.match.mockResolvedValue(online("x"));
        await store.importFromSpotify({ liked: false, playlists: [playlist("p1")] });
        await flush();
        expect(mock.startDownload).not.toHaveBeenCalled();
        expect(status("x")).toBe("done");
        expect(entries("pl-Spotify p1")).toEqual(["t-x"]);
    });

    it("marks songs it couldn't match", async () => {
        load();
        mock.spotifyTracks.mockResolvedValue([spotify("none"), spotify("error")]);
        mock.match.mockImplementation(async track => {
            if (track.spotifyId === "error") throw new Error("Rate limited");
            return null;
        });
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush();
        expect(items().none).toMatchObject({ status: "unmatched", error: "No confident match online." });
        expect(items().error).toMatchObject({ status: "unmatched", error: "Rate limited" });
    });

    it("drops a match for a song skipped meanwhile", async () => {
        load();
        let resolve!: (track: OnlineTrack) => void;
        mock.match.mockReturnValueOnce(new Promise(r => (resolve = r)));
        mock.spotifyTracks.mockResolvedValue([spotify("x")]);
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush(1);
        expect(status("x")).toBe("matching");
        await store.skipItem("x");
        resolve(online("x"));
        await flush();
        expect(items().x).toBeUndefined();
        expect(mock.startDownload).not.toHaveBeenCalled();
    });

    it("follows downloads that were cancelled or failed", async () => {
        load();
        mock.spotifyTracks.mockResolvedValue([spotify("x"), spotify("y")]);
        mock.match.mockImplementation(async track => online(track.spotifyId));
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush();
        useDownloads.setState({ jobs: { "rec-x": { state: "queued" }, "rec-y": { state: "downloading" } } });
        useDownloads.setState({ jobs: { "rec-y": { state: "failed", error: "Video gone" } } });
        expect(items().x).toMatchObject({ status: "cancelled", error: "Download cancelled." });
        expect(items().y).toMatchObject({ status: "unmatched", error: "Video gone" });
        // Nothing changed in the jobs: nothing to do.
        useDownloads.setState({});
    });

    it("reuses the playlist made last time, and names new ones apart from existing ones", async () => {
        load();
        useCollections.setState({ playlists: [{ id: "mine", name: "Mix", entries: [] }, { id: "mine2", name: "mix (spotify)", entries: [] }] });
        mock.spotifyTracks.mockResolvedValue([]);
        await store.importFromSpotify({ liked: false, playlists: [playlist("p1", "Mix")] });
        expect(useCollections.getState().playlists.map(p => p.name)).toEqual(["Mix", "mix (spotify)", "Mix (Spotify 2)"]);
        await store.importFromSpotify({ liked: false, playlists: [playlist("p1", "Mix")] });
        expect(useCollections.getState().playlists).toHaveLength(3);
        await store.importFromSpotify({ liked: false, playlists: [playlist("p2", "Fresh")] });
        expect(useCollections.getState().playlists.at(-1)!.name).toBe("Fresh");
    });

    it("skips a playlist it couldn't make", async () => {
        load();
        mock.createFails = true;
        mock.spotifyTracks.mockResolvedValue([spotify("x")]);
        await expect(store.importFromSpotify({ liked: false, playlists: [playlist("p1")] })).resolves.toEqual({ inLibrary: 0, queued: 0 });
    });

    it("keeps what it queued when reading Spotify fails partway", async () => {
        load();
        mock.paused = true;
        mock.spotifyTracks.mockResolvedValueOnce([spotify("x")]).mockRejectedValueOnce(new Error("Spotify down"));
        await expect(store.importFromSpotify({ liked: true, playlists: [playlist("p1")] })).rejects.toThrow("Spotify down");
        expect(status("x")).toBe("pending");
        expect(store.useImports.getState().fetching).toBeNull();
    });

    it("merges a song queued again, without repeating a target", async () => {
        load();
        mock.paused = true;
        mock.spotifyTracks.mockResolvedValue([spotify("x")]);
        await store.importFromSpotify({ liked: true, playlists: [playlist("p1")] });
        await store.importFromSpotify({ liked: true, playlists: [playlist("p1"), playlist("p2")] });
        expect(items().x.targets!.map(t => (t.kind === "liked" ? "liked" : t.playlistId))).toEqual([
            "pl-Spotify p1",
            "liked",
            "pl-Spotify p2",
        ]);
    });

    it("starts a finished song over when it's imported again", async () => {
        load({ saved: { version: 1, items: [], playlistLinks: {}, positions: {} } });
        store.useImports.setState({ items: { x: { spotify: spotify("x"), status: "done", online: online("x"), error: null, targets: [{ kind: "liked", likedAt: "old" }] } } });
        mock.paused = true;
        mock.spotifyTracks.mockResolvedValue([spotify("x", { addedAt: "new" })]);
        await store.importFromSpotify({ liked: true, playlists: [] });
        expect(items().x).toMatchObject({ status: "pending", online: null, targets: [{ kind: "liked", likedAt: "new" }] });
    });

    it("waits while downloads are paused, and carries on when resumed", async () => {
        load();
        mock.paused = true;
        mock.spotifyTracks.mockResolvedValue([spotify("x")]);
        mock.match.mockResolvedValue(online("x"));
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush();
        expect(mock.match).not.toHaveBeenCalled();
        mock.paused = false;
        mock.resume!();
        await flush();
        expect(mock.startDownload).toHaveBeenCalled();
    });

    it("runs one loop at a time, picking up songs queued meanwhile", async () => {
        load();
        let release!: () => void;
        mock.match.mockImplementationOnce(() => new Promise(r => (release = () => r(online("x")))));
        mock.match.mockImplementation(async track => online(track.spotifyId));
        mock.spotifyTracks.mockResolvedValueOnce([spotify("x")]);
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush(1);
        mock.spotifyTracks.mockResolvedValueOnce([spotify("y")]);
        await store.importFromSpotify({ liked: true, playlists: [] });
        release();
        await flush();
        expect(mock.startDownload.mock.calls.map(c => c[0].recordingId)).toEqual(["rec-x", "rec-y"]);
    });

    it("retries, uses a chosen match, skips, clears and cancels", async () => {
        load();
        mock.paused = true;
        const item = (s: ImportStatus): ImportItem => ({ spotify: spotify(s), status: s, online: null, error: "e", targets: [] });
        store.useImports.setState({
            items: Object.fromEntries((["unmatched", "cancelled", "done", "pending", "downloading"] as const).map(s => [s, item(s)])),
        });

        await store.retryItem("unmatched");
        expect(items().unmatched).toMatchObject({ status: "pending", error: null });
        await store.chooseImportMatch("cancelled", online("c"));
        expect(items().cancelled).toMatchObject({ status: "pending", online: online("c"), error: null });

        store.useImports.setState({ items: { ...items(), unmatched: item("unmatched"), cancelled: item("cancelled") } });
        await store.clearFinished();
        expect(Object.keys(items()).sort()).toEqual(["downloading", "pending"]);

        store.useImports.setState({ items: { ...items(), done: item("done") } });
        await store.cancelAll();
        expect(Object.keys(items())).toEqual(["done"]);
        expect(mock.client.retryImportItem).not.toHaveBeenCalled();
    });

    it("stops the running loop when everything is cancelled", async () => {
        load();
        let release!: () => void;
        mock.match.mockImplementationOnce(() => new Promise(r => (release = () => r(online("x")))));
        mock.spotifyTracks.mockResolvedValue([spotify("x"), spotify("y")]);
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush(1);
        await store.cancelAll();
        release();
        await flush();
        expect(mock.match).toHaveBeenCalledTimes(1);
    });

    it("saves its queue, and picks it up again after a restart", async () => {
        load();
        mock.paused = true;
        mock.spotifyTracks.mockResolvedValue([spotify("x"), spotify("y")]);
        await store.importFromSpotify({ liked: false, playlists: [playlist("p1")] });
        store.useImports.setState({
            items: {
                ...items(),
                y: { ...items().y, status: "downloading" },
                z: { spotify: spotify("z"), status: "done", online: null, error: null },
            },
        });
        const saved = storage.readJson<{ items: { spotify: { spotifyId: string } }[] }>("music-player-spotify-import", { items: [] });
        expect(saved.items.map(i => i.spotify.spotifyId)).toEqual(["x", "y"]);

        load();
        // Running downloads start again; links and positions come back.
        expect(items().y.status).toBe("pending");
        expect(store.useImports.getState().playlistLinks).toEqual({ p1: "pl-Spotify p1" });
        expect(store.useImports.getState().positions["pl-Spotify p1"]).toEqual({});
    });

    it("ignores a saved queue it can't read", () => {
        for (const saved of [{ version: 2, items: [] }, { version: 1, items: "x" }, null]) {
            load({ saved });
            expect(items()).toEqual({});
        }
        load({ saved: { version: 1, items: [null, { spotify: {} }, { spotify: spotify("ok"), status: "unmatched" }] } });
        expect(Object.keys(items())).toEqual(["ok"]);
        expect(store.useImports.getState()).toMatchObject({ playlistLinks: {}, positions: {} });
    });

    it("resumes an interrupted import once the library is loaded", async () => {
        load({ saved: { version: 1, items: [{ spotify: spotify("x"), status: "matching", online: null, error: null }] } });
        useLibrary.setState({ status: "loading" });
        mock.match.mockResolvedValue(online("x"));
        store.resumeImports();
        await flush();
        expect(mock.match).not.toHaveBeenCalled();
        useLibrary.setState({ status: "loading" });
        useLibrary.setState({ status: "ready" });
        await flush();
        expect(mock.startDownload).toHaveBeenCalled();
    });

    it("resumes at once when the library is ready, and only with songs waiting", async () => {
        load({ saved: { version: 1, items: [{ spotify: spotify("x"), status: "pending", online: online("x"), error: null }] } });
        store.resumeImports();
        await flush();
        expect(mock.match).not.toHaveBeenCalled();
        expect(mock.startDownload).toHaveBeenCalledTimes(1);

        storage.storage.removeItem("music-player-spotify-import");
        load();
        store.resumeImports();
        await flush();
        expect(mock.startDownload).toHaveBeenCalledTimes(1);
    });

    it("loads its own queue when asked, keeping what's shown", async () => {
        load();
        store.useImports.setState({ items: { x: { spotify: spotify("x"), status: "pending", online: null, error: null } } });
        await store.loadImports();
        expect(Object.keys(items())).toEqual(["x"]);
        expect(mock.client.importState).not.toHaveBeenCalled();
    });

    it("reads the Client ID from settings", () => {
        load();
        expect(store.spotifyClientId()).toBe("");
        require("../settings").updateSettings({ spotifyClientId: "abc" });
        expect(store.spotifyClientId()).toBe("abc");
    });
});

describe("with a server", () => {
    const serverItem = (id: string, status: ImportStatus = "pending"): ImportItem => ({ spotify: spotify(id), status, online: null, error: null });

    it("shows the server's queue, kept current by its events", async () => {
        load({ onServer: true, saved: { version: 1, items: [serverItem("local")] } });
        expect(store.useImports.getState()).toMatchObject({ items: {}, loaded: false, source: "server" });
        mock.client.importState.mockResolvedValue({ items: [serverItem("a"), serverItem("b")], fetching: "Mix" });
        await store.loadImports();
        expect(store.useImports.getState()).toMatchObject({ loaded: true, fetching: "Mix" });
        expect(Object.keys(items())).toEqual(["a", "b"]);

        store.applyImportEvent({ item: serverItem("a", "downloading") });
        store.applyImportEvent({ removed: ["b"] });
        store.applyImportEvent({ fetching: null });
        expect(items()).toEqual({ a: serverItem("a", "downloading") });
        expect(store.useImports.getState().fetching).toBeNull();
        store.applyImportEvent({ fetching: undefined });
        expect(store.useImports.getState().fetching).toBeNull();

        // Nothing of the server's queue is saved on the phone.
        expect(storage.readJson<{ items: unknown[] }>("music-player-spotify-import", { items: [] }).items).toEqual([serverItem("local")]);
    });

    it("keeps what's shown while offline", async () => {
        load({ onServer: true });
        store.useImports.setState({ items: { a: serverItem("a") } });
        mock.client.importState.mockRejectedValue(new Error("offline"));
        await store.loadImports();
        expect(Object.keys(items())).toEqual(["a"]);
    });

    it("switches between the server's queue and the phone's own", async () => {
        load({ saved: { version: 1, items: [serverItem("local")] } });
        mock.onServer = true;
        mock.client.importState.mockResolvedValue({ items: [serverItem("srv")], fetching: null });
        const loading = store.loadImports();
        expect(store.useImports.getState()).toMatchObject({ items: {}, loaded: false, source: "server" });
        await loading;
        expect(Object.keys(items())).toEqual(["srv"]);

        mock.onServer = false;
        await store.loadImports();
        expect(store.useImports.getState()).toMatchObject({ loaded: true, source: "local" });
        expect(Object.keys(items())).toEqual(["local"]);
    });

    it("drops a server answer that came after leaving it", async () => {
        load({ onServer: true });
        let resolve!: (state: { items: unknown[]; fetching: null }) => void;
        mock.client.importState.mockReturnValueOnce(new Promise(r => (resolve = r)));
        const loading = store.loadImports();
        mock.onServer = false;
        store.forgetImports();
        resolve({ items: [serverItem("late")], fetching: null });
        await loading;
        expect(items().late).toBeUndefined();
        expect(store.useImports.getState().source).toBe("local");
    });

    it("ignores server events while showing the phone's own queue", () => {
        load();
        store.applyImportEvent({ item: serverItem("a") });
        expect(items()).toEqual({});
    });

    it("starts imports on the server", async () => {
        load({ onServer: true });
        const selection = { liked: true, playlists: [playlist("p1")] };
        await expect(store.importFromSpotify(selection)).resolves.toEqual({ inLibrary: 1, queued: 2 });
        expect(mock.client.startImport).toHaveBeenCalledWith(selection);
        expect(mock.spotifyTracks).not.toHaveBeenCalled();
    });

    it("sends the user's choices to the server, and says when that fails", async () => {
        load({ onServer: true });
        await store.retryItem("a");
        await store.chooseImportMatch("a", online("a"));
        await store.skipItem("a");
        await store.clearFinished();
        await store.cancelAll();
        expect(mock.client.retryImportItem).toHaveBeenCalledWith("a");
        expect(mock.client.chooseImportMatch).toHaveBeenCalledWith("a", online("a"));
        expect(mock.client.skipImportItem).toHaveBeenCalledWith("a");
        expect(mock.client.clearFinishedImports).toHaveBeenCalled();
        expect(mock.client.cancelAllImports).toHaveBeenCalled();

        mock.client.skipImportItem.mockRejectedValueOnce(new Error("offline"));
        await store.skipItem("a");
        expect(mock.notify).toHaveBeenCalledWith("Couldn't skip it: offline");
    });

    it("leaves placing and download tracking to the server", async () => {
        load({ onServer: true });
        store.useImports.setState({ items: { a: { ...serverItem("a", "downloading"), online: online("a") } } });
        mock.downloadDone!("rec-a", libraryTrack("a"));
        useDownloads.setState({ jobs: { "rec-a": { state: "failed", error: "x" } } });
        mock.resume!();
        await flush();
        expect(status("a")).toBe("downloading");
        expect(mock.likes).toEqual([]);
        store.resumeImports();
        expect(mock.match).not.toHaveBeenCalled();
    });

    it("stops the phone's own loop when the server is joined", async () => {
        load();
        let release!: () => void;
        mock.match.mockImplementationOnce(() => new Promise(r => (release = () => r(null))));
        mock.spotifyTracks.mockResolvedValue([spotify("x"), spotify("y")]);
        await store.importFromSpotify({ liked: true, playlists: [] });
        await flush(1);
        mock.onServer = true;
        store.forgetImports();
        release();
        await flush();
        expect(mock.match).toHaveBeenCalledTimes(1);
    });
});
