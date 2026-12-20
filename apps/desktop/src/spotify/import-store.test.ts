import type { OnlineTrack, Playlist, SpotifyTrack, Track } from "@music/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, track } from "../test/fixtures";
import { emitEvent, invokeCalls, onInvoke } from "../test/tauri";

// The mocked module carries its session mock, which survives `vi.resetModules`.
vi.mock("../server/server-session", async () => {
    const { sessionMock } = await import("../test/session-mock");
    return { ...sessionMock.module, sessionMock };
});

/** An in-memory stand-in for the collections store's playlist and like actions. */
const collections = vi.hoisted(() => {
    const state = { playlists: [] as Playlist[], likes: [] as { trackId: string; likedAt: string }[], entry: 0, failCreate: false };
    return {
        state,
        reset() {
            state.playlists = [];
            state.likes = [];
            state.entry = 0;
            state.failCreate = false;
        },
    };
});

vi.mock("../stores/collections-store", async () => {
    const { create } = await import("zustand");
    const useCollectionsStore = create(() => ({ playlists: collections.state.playlists }));
    const sync = () => useCollectionsStore.setState({ playlists: [...collections.state.playlists] });
    const find = (id: string) => collections.state.playlists.find(p => p.id === id);
    return {
        useCollectionsStore,
        createPlaylist: vi.fn(async (name: string) => {
            if (collections.state.failCreate) return null;
            const p: Playlist = { id: `pl-${collections.state.playlists.length + 1}`, name, entries: [] } as unknown as Playlist;
            collections.state.playlists.push(p);
            sync();
            return p;
        }),
        appendToPlaylist: vi.fn(async (id: string, trackIds: string[]) => {
            const p = find(id);
            if (!p) return null;
            for (const trackId of trackIds) p.entries.push({ entryId: `e${++collections.state.entry}`, trackId, addedAt: "x" });
            sync();
            return structuredClone(p);
        }),
        movePlaylistEntry: vi.fn(async (id: string, entryId: string, to: number) => {
            const p = find(id)!;
            const from = p.entries.findIndex(e => e.entryId === entryId);
            const [moved] = p.entries.splice(from, 1);
            p.entries.splice(to, 0, moved);
        }),
        likeTracks: vi.fn(async (likes: { trackId: string; likedAt: string }[]) => {
            collections.state.likes.push(...likes);
        }),
    };
});

type Modules = {
    imports: typeof import("./import-store");
    downloads: typeof import("../online/download-store");
    library: typeof import("../stores/library-store");
    pause: typeof import("../online/download-pause");
    session: typeof import("../test/session-mock")["sessionMock"];
    collectionsStore: typeof import("../stores/collections-store");
};

let m: Modules;
let stops: (() => void)[] = [];

async function load(): Promise<Modules> {
    vi.resetModules();
    const { sessionMock } = (await import("../server/server-session")) as unknown as { sessionMock: Modules["session"] };
    sessionMock.reset();
    const library = await import("../stores/library-store");
    library.useLibraryStore.setState({ musicFolder: "/m", status: "ready" });
    m = {
        imports: await import("./import-store"),
        downloads: await import("../online/download-store"),
        library,
        pause: await import("../online/download-pause"),
        collectionsStore: await import("../stores/collections-store"),
        session: sessionMock,
    };
    m.downloads.useDownloadStore.setState({ jobs: {} });
    stops.push(m.downloads.listenForDownloads());
    return m;
}

const spotify = (id: string, fields: Partial<SpotifyTrack> = {}): SpotifyTrack => ({
    spotifyId: id,
    title: `Song ${id}`,
    artists: ["Band"],
    album: null,
    durationMs: 180_000,
    isrc: null,
    addedAt: null,
    ...fields,
});

const online = (id: string, fields: Partial<OnlineTrack> = {}) =>
    ({ recordingId: `rec-${id}`, title: `Song ${id}`, artists: [{ name: "Band" }], artistCredit: "Band", isrc: null, lengthMs: 180_000, source: "musicbrainz", ...fields }) as OnlineTrack;

const items = () => m.imports.useImportStore.getState().items;
const status = (id: string) => items()[id]?.status;
const setLibrary = (tracks: Track[]) => m.library.useLibraryStore.setState({ tracks });

beforeEach(() => {
    onInvoke("set_downloads_paused", undefined);
    collections.reset();
    localStorage.clear();
    onInvoke("start_download", "job");
    onInvoke("online_match", (args: { title: string }) => online(args.title.replace("Song ", "")));
});

afterEach(async () => {
    stops.forEach(stop => stop());
    stops = [];
    // Let a running queue loop see that the test is over.
    m?.imports.cancelAllImports();
    await flush(10);
    const { mergeSettings } = await import("../settings");
    mergeSettings({ server: null, downloadsPaused: false });
});

/** Waits for the import queue to go quiet. */
const settle = () => vi.waitFor(() => expect(Object.values(items()).some(i => i.status === "pending" || i.status === "matching")).toBe(false));

describe("coreTitle", () => {
    it("strips edition suffixes and credits but keeps variants", async () => {
        const { coreTitle } = await load().then(x => x.imports);
        expect(coreTitle("Song - Remastered 2011")).toBe("Song");
        expect(coreTitle("Song - Live at Wembley")).toBe("Song - Live at Wembley");
        expect(coreTitle("Song (feat. X) [Explicit]")).toBe("Song");
        expect(coreTitle("Song (Acoustic)")).toBe("Song (Acoustic)");
        expect(coreTitle("(feat. X)")).toBe("(feat. X)");
    });
});

describe("importFromSpotify", () => {
    it("fills a new playlist with songs already in the library and queues the rest", async () => {
        await load();
        setLibrary([track({ id: "have", title: "Song a", artist: "Band", duration: 180 }), track({ id: "have2", title: "Song c", artist: "Band" })]);
        onInvoke("spotify_tracks", [spotify("a"), spotify("b"), spotify("c", { title: "Song c - 2011 Remaster" })]);
        const summary = await m.imports.importFromSpotify({ liked: false, playlists: [{ id: "sp1", name: "Mix" } as never] });

        expect(summary).toEqual({ inLibrary: 2, queued: 1 });
        expect(collections.state.playlists[0]).toMatchObject({ name: "Mix", entries: [{ trackId: "have" }, { trackId: "have2" }] });
        expect(m.imports.useImportStore.getState().playlistLinks).toEqual({ sp1: "pl-1" });
        expect(m.imports.useImportStore.getState().positions["pl-1"]).toEqual({ have: 0, have2: 2 });

        // b is matched online and handed to the downloads.
        await settle();
        expect(items().b).toMatchObject({ status: "downloading", online: { recordingId: "rec-b" }, targets: [{ kind: "playlist", playlistId: "pl-1", position: 1 }] });
        expect(m.downloads.useDownloadStore.getState().jobs["rec-b"]).toBeDefined();

        // When it finishes it goes to its Spotify position.
        emitEvent("download:update", { recordingId: "rec-b", jobId: "job", state: "done", track: track({ id: "new-b" }) });
        await vi.waitFor(() => expect(collections.state.playlists[0].entries.map(e => e.trackId)).toEqual(["have", "new-b", "have2"]));
        expect(status("b")).toBe("done");
    });

    it("re-uses the playlist made last time and names new ones uniquely", async () => {
        await load();
        collections.state.playlists.push({ id: "mine", name: "Mix", entries: [] } as never, { id: "x", name: "mix (spotify)", entries: [] } as never);
        m.collectionsStore.useCollectionsStore.setState({ playlists: [...collections.state.playlists] });
        onInvoke("spotify_tracks", []);
        await m.imports.importFromSpotify({ liked: false, playlists: [{ id: "sp1", name: "Mix" } as never] });
        expect(collections.state.playlists.at(-1)!.name).toBe("Mix (Spotify 2)");
        await m.imports.importFromSpotify({ liked: false, playlists: [{ id: "sp1", name: "Mix" } as never] });
        expect(collections.state.playlists).toHaveLength(3);
    });

    it("skips a playlist it couldn't create", async () => {
        await load();
        collections.state.failCreate = true;
        onInvoke("spotify_tracks", [spotify("a")]);
        expect(await m.imports.importFromSpotify({ liked: false, playlists: [{ id: "sp1", name: "Mix" } as never] })).toEqual({ inLibrary: 0, queued: 0 });
    });

    it("likes songs in the library and queues the others, keeping Spotify's order", async () => {
        await load();
        vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:00:10Z"));
        setLibrary([track({ id: "have", title: "Song a", artist: "Band" })]);
        onInvoke("spotify_tracks", [spotify("a"), spotify("b", { addedAt: "2025-05-05T00:00:00Z" }), spotify("c")]);
        expect(await m.imports.importFromSpotify({ liked: true, playlists: [] })).toEqual({ inLibrary: 1, queued: 2 });
        vi.restoreAllMocks();
        expect(collections.state.likes).toEqual([{ trackId: "have", likedAt: "2026-01-01T00:00:10.000Z" }]);
        expect(items().b.targets).toEqual([{ kind: "liked", likedAt: "2025-05-05T00:00:00Z" }]);
        expect(items().c.targets).toEqual([{ kind: "liked", likedAt: "2026-01-01T00:00:08.000Z" }]);
        expect(invokeCalls("spotify_tracks")).toEqual([{ source: { kind: "liked" } }]);
    });

    it("merges targets for a song that's in several places", async () => {
        await load();
        await m.pause.setDownloadsPaused(true);
        onInvoke("spotify_tracks", [spotify("a"), spotify("a")]);
        await m.imports.importFromSpotify({ liked: true, playlists: [{ id: "sp1", name: "Mix" } as never] });
        expect(items().a.targets.map(t => t.kind)).toEqual(["playlist", "liked"]);
        expect(items().a.status).toBe("pending");
    });

    it("clears the progress message when reading Spotify fails", async () => {
        await load();
        onInvoke("spotify_tracks", () => Promise.reject({ kind: "network", message: "down" }));
        await expect(m.imports.importFromSpotify({ liked: true, playlists: [] })).rejects.toMatchObject({ message: "down" });
        expect(m.imports.useImportStore.getState().fetching).toBeNull();
    });

    it("needs a music folder to save songs in", async () => {
        await load();
        m.library.useLibraryStore.setState({ musicFolder: null });
        onInvoke("spotify_tracks", [spotify("a")]);
        await expect(m.imports.importFromSpotify({ liked: true, playlists: [] })).rejects.toThrow(
            "Choose a music folder in Settings first: imported songs are saved there.",
        );
        expect(invokeCalls("spotify_tracks")).toEqual([]);
    });

    it("loads the library first when it hasn't been, so songs in it aren't downloaded again", async () => {
        await load();
        const tracks = [track({ id: "have", title: "Song a", artist: "Band" })];
        const refresh = vi.fn(async () => {
            m.library.useLibraryStore.setState({ status: "ready", tracks });
            return tracks;
        });
        m.library.useLibraryStore.setState({ status: "idle", tracks: [], refresh });
        await m.pause.setDownloadsPaused(true);
        onInvoke("spotify_tracks", [spotify("a"), spotify("b")]);
        expect(await m.imports.importFromSpotify({ liked: true, playlists: [] })).toEqual({ inLibrary: 1, queued: 1 });
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("waits for a running scan to finish before matching against the library", async () => {
        await load();
        await m.pause.setDownloadsPaused(true);
        m.library.useLibraryStore.setState({ status: "scanning", tracks: [] });
        onInvoke("spotify_tracks", [spotify("a"), spotify("b")]);
        let done = false;
        const importing = m.imports.importFromSpotify({ liked: true, playlists: [] }).finally(() => (done = true));
        await flush(10);
        // More songs arrive while it's still scanning.
        m.library.useLibraryStore.setState({ tracks: [track({ id: "x", title: "Other" })] });
        await flush(10);
        expect(done).toBe(false);
        m.library.useLibraryStore.setState({ status: "ready", tracks: [track({ id: "have", title: "Song a", artist: "Band" })] });
        expect(await importing).toEqual({ inLibrary: 1, queued: 1 });
    });

    it("lets the server run it in server mode", async () => {
        await load();
        const { mergeSettings } = await import("../settings");
        mergeSettings({ server: { host: "h", port: 1, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" } });
        m.session.state.client = { startImport: vi.fn(async () => ({ inLibrary: 3, queued: 4 })) };
        expect(await m.imports.importFromSpotify({ liked: true, playlists: [] })).toEqual({ inLibrary: 3, queued: 4 });
        m.session.state.client.startImport.mockRejectedValueOnce(new Error("no login"));
        await expect(m.imports.importFromSpotify({ liked: true, playlists: [] })).rejects.toThrow("no login");
    });
});

describe("matching", () => {
    async function queued(...tracks: SpotifyTrack[]) {
        onInvoke("spotify_tracks", tracks);
        await m.imports.importFromSpotify({ liked: true, playlists: [] });
        await settle();
    }

    it("marks songs with no match or a failed lookup", async () => {
        await load();
        onInvoke("online_match", (args: { title: string }) => (args.title === "Song a" ? null : Promise.reject({ kind: "network", message: "offline" })));
        await queued(spotify("a"), spotify("b"));
        expect(items().a).toMatchObject({ status: "unmatched", error: "No confident match online." });
        expect(items().b).toMatchObject({ status: "unmatched", error: "offline" });
    });

    it("places a match that's already in the library without downloading", async () => {
        await load();
        setLibrary([track({ id: "lib", musicbrainzRecordingId: "rec-a" })]);
        onInvoke("spotify_tracks", [spotify("a", { title: "Different" })]);
        onInvoke("online_match", online("a"));
        await m.imports.importFromSpotify({ liked: true, playlists: [] });
        await vi.waitFor(() => expect(collections.state.likes.map(l => l.trackId)).toEqual(["lib"]));
        expect(status("a")).toBe("done");
        expect(invokeCalls("start_download")).toEqual([]);
    });

    it("forgets a song skipped while it was being matched", async () => {
        await load();
        let release!: (v: OnlineTrack) => void;
        onInvoke("online_match", () => new Promise(r => (release = r)));
        onInvoke("spotify_tracks", [spotify("a")]);
        await m.imports.importFromSpotify({ liked: true, playlists: [] });
        await vi.waitFor(() => expect(status("a")).toBe("matching"));
        m.imports.skipImportItem("a");
        release(online("a"));
        await flush(10);
        expect(items()).toEqual({});
        expect(invokeCalls("start_download")).toEqual([]);
    });

    it("waits while downloads are paused and carries on when resumed", async () => {
        await load();
        await m.pause.setDownloadsPaused(true);
        onInvoke("spotify_tracks", [spotify("a")]);
        await m.imports.importFromSpotify({ liked: true, playlists: [] });
        await flush(10);
        expect(status("a")).toBe("pending");
        await m.pause.setDownloadsPaused(false);
        await vi.waitFor(() => expect(status("a")).toBe("downloading"));
    });

    it("marks a dismissed download as cancelled, and retries it", async () => {
        await load();
        await queued(spotify("a"));
        await vi.waitFor(() => expect(m.downloads.useDownloadStore.getState().jobs["rec-a"]).toBeDefined());
        m.downloads.useDownloadStore.setState({ jobs: {} });
        expect(items().a).toMatchObject({ status: "cancelled", error: "Download cancelled." });
        m.imports.retryImportItem("a");
        await vi.waitFor(() => expect(status("a")).toBe("downloading"));
        expect(invokeCalls("online_match")).toHaveLength(1);
    });

    it("downloads a match the user picked", async () => {
        await load();
        onInvoke("online_match", null);
        await queued(spotify("a"));
        m.imports.chooseImportMatch("a", online("z"));
        await vi.waitFor(() => expect(items().a).toMatchObject({ status: "downloading", online: { recordingId: "rec-z" } }));
    });

    it("clears finished items and cancels the rest", async () => {
        await load();
        onInvoke("online_match", null);
        await queued(spotify("a"), spotify("b"));
        m.imports.useImportStore.setState(s => ({ items: { ...s.items, b: { ...s.items.b, status: "done" } } }));
        m.imports.cancelAllImports();
        expect(Object.keys(items())).toEqual(["b"]);
        m.imports.clearFinishedImports();
        expect(items()).toEqual({});
    });
});

describe("saving", () => {
    it("saves unfinished items and restores them after a restart", async () => {
        await load();
        await m.pause.setDownloadsPaused(true);
        onInvoke("spotify_tracks", [spotify("a"), spotify("b")]);
        await m.imports.importFromSpotify({ liked: true, playlists: [] });
        m.imports.useImportStore.setState(s => ({ items: { ...s.items, a: { ...s.items.a, status: "downloading" }, b: { ...s.items.b, status: "done" } } }));
        const saved = JSON.parse(localStorage.getItem("music-player-spotify-import")!);
        expect(saved.items.map((i: { spotify: SpotifyTrack }) => i.spotify.spotifyId)).toEqual(["a"]);

        localStorage.setItem("music-player-spotify-import", JSON.stringify({ ...saved, items: [...saved.items, { ...saved.items[0], status: "done" }, { bad: 1 }] }));
        await load();
        expect(items()).toEqual({ a: expect.objectContaining({ status: "pending" }) });
    });

    it("ignores a corrupt, old or missing save", async () => {
        localStorage.setItem("music-player-spotify-import", "{bad");
        await load();
        expect(items()).toEqual({});
        localStorage.setItem("music-player-spotify-import", JSON.stringify({ version: 0, items: [] }));
        await load();
        expect(items()).toEqual({});
        localStorage.setItem("music-player-spotify-import", JSON.stringify({ version: 1, items: [] }));
        await load();
        expect(m.imports.useImportStore.getState()).toMatchObject({ playlistLinks: {}, positions: {} });
    });

    it("keeps going when storage is full", async () => {
        await load();
        const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("full");
        });
        expect(() => m.imports.useImportStore.setState({ playlistLinks: { a: "b" } })).not.toThrow();
        setItem.mockRestore();
    });

    it("re-keys saved positions to new track ids", async () => {
        await load();
        m.imports.useImportStore.setState({ positions: { p: { old: 1, keep: 2 } } });
        m.imports.remapImportTrackIds(new Map([["other", "x"]]));
        const before = m.imports.useImportStore.getState().positions;
        m.imports.remapImportTrackIds(new Map([["other", "x"]]));
        expect(m.imports.useImportStore.getState().positions).toBe(before);
        m.imports.remapImportTrackIds(new Map([["old", "new"]]));
        expect(m.imports.useImportStore.getState().positions).toEqual({ p: { new: 1, keep: 2 } });
    });
});

describe("resumeSpotifyImport", () => {
    it("continues once the library is ready", async () => {
        await load();
        m.imports.useImportStore.setState({ items: { a: { spotify: spotify("a"), status: "pending", online: null, error: null, targets: [] } } });
        m.library.useLibraryStore.setState({ status: "scanning" });
        const stop = m.imports.resumeSpotifyImport();
        await flush();
        expect(status("a")).toBe("pending");
        m.library.useLibraryStore.setState({ status: "ready" });
        await vi.waitFor(() => expect(status("a")).toBe("downloading"));
        stop();
        m.imports.resumeSpotifyImport()();
    });
});

describe("server mode", () => {
    async function serverMode() {
        await load();
        m.session.state.client = {
            importState: vi.fn(async () => ({ items: [{ spotify: spotify("s"), status: "matching", online: null, error: null, targets: [] }], fetching: "Reading…" })),
            retryImportItem: vi.fn(async () => {}),
            chooseImportMatch: vi.fn(async () => {}),
            skipImportItem: vi.fn(async () => {}),
            clearFinishedImports: vi.fn(async () => {}),
            cancelAllImports: vi.fn(async () => {}),
        };
        m.library.useLibraryStore.setState({ source: "server" });
        await vi.waitFor(() => expect(status("s")).toBe("matching"));
        return m.session.state.client;
    }

    it("mirrors the server's queue and follows its events", async () => {
        await serverMode();
        expect(m.imports.useImportStore.getState()).toMatchObject({ source: "server", fetching: "Reading…" });
        m.imports.applyServerImportEvent({ item: { spotify: spotify("t"), status: "done", online: null, error: null, targets: [] } });
        m.imports.applyServerImportEvent({ removed: ["s"] });
        m.imports.applyServerImportEvent({ fetching: undefined });
        expect(Object.keys(items())).toEqual(["t"]);
        expect(m.imports.useImportStore.getState().fetching).toBeNull();
        expect(localStorage.getItem("music-player-spotify-import")).toBeNull();
    });

    it("sends queue actions to the server", async () => {
        const client = await serverMode();
        m.imports.retryImportItem("s");
        m.imports.chooseImportMatch("s", online("x"));
        m.imports.skipImportItem("s");
        m.imports.clearFinishedImports();
        m.imports.cancelAllImports();
        m.imports.continueSpotifyImport();
        await vi.waitFor(() => expect(client.cancelAllImports).toHaveBeenCalled());
        expect(client.retryImportItem).toHaveBeenCalledWith("s");
        expect(client.chooseImportMatch).toHaveBeenCalledWith("s", expect.objectContaining({ recordingId: "rec-x" }));
        expect(client.skipImportItem).toHaveBeenCalledWith("s");
        expect(client.clearFinishedImports).toHaveBeenCalled();
    });

    it("logs failed actions and loads", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const client = await serverMode();
        client.retryImportItem.mockRejectedValueOnce(new Error("x"));
        m.imports.retryImportItem("s");
        client.importState.mockRejectedValueOnce(new Error("y"));
        await m.imports.loadImportsFor("server");
        await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
        error.mockRestore();
    });

    it("leaves server downloads and resumes to the server", async () => {
        await serverMode();
        const before = items();
        emitEvent("download:update", { recordingId: "rec-s", jobId: "j", state: "done", track: track({ id: "n" }) });
        m.downloads.useDownloadStore.setState({ jobs: { x: {} as never } });
        m.imports.resumeSpotifyImport();
        expect(items()).toBe(before);
    });

    it("ignores server events in local mode, and goes back to its own queue", async () => {
        await serverMode();
        m.library.useLibraryStore.setState({ source: "local" });
        await vi.waitFor(() => expect(m.imports.useImportStore.getState().source).toBe("local"));
        m.imports.applyServerImportEvent({ removed: ["x"] });
        expect(items()).toEqual({});
    });
});
