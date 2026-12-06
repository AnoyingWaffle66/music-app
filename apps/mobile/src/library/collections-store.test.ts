import type { Playlist } from "@music/shared-types";

/** The server, for collections: answers like the real one, or is unreachable. */
const mockServer = {
    online: true,
    data: { playlists: [] as Playlist[], likes: [] as { trackId: string; likedAt: string }[] },
    failNext: null as Error | null,
};
jest.mock("../server/session", () => {
    const { ApiError } = require("@music/api-client");
    const guard =
        <A extends unknown[], R>(fn: (...args: A) => R) =>
        async (...args: A) => {
            if (mockServer.failNext) {
                const error = mockServer.failNext;
                mockServer.failNext = null;
                throw error;
            }
            if (!mockServer.online) throw new ApiError("network", "offline");
            return structuredClone(fn(...args));
        };
    const find = (id: string) => {
        const playlist = mockServer.data.playlists.find(p => p.id === id);
        if (!playlist) throw new ApiError("notFound", "No such playlist");
        return playlist;
    };
    let entry = 0;
    const client = {
        collections: guard(() => mockServer.data),
        createPlaylist: guard((name: string, _d: unknown, id: string) => {
            const p = { id, name, entries: [], createdAt: "x", updatedAt: "x" } as unknown as Playlist;
            mockServer.data.playlists.push(p);
            return p;
        }),
        addTracks: guard((id: string, trackIds: string[]) => {
            const p = find(id);
            for (const trackId of trackIds) p.entries.push({ entryId: `e${++entry}`, trackId, addedAt: "x" });
            return p;
        }),
        setLiked: guard((trackId: string, liked: boolean) => {
            mockServer.data.likes = liked ? [...mockServer.data.likes, { trackId, likedAt: "2026-01-01" }] : mockServer.data.likes.filter(l => l.trackId !== trackId);
            return mockServer.data.likes;
        }),
        setLikedAt: guard((trackId: string, likedAt: string) => {
            mockServer.data.likes = mockServer.data.likes.map(l => (l.trackId === trackId ? { ...l, likedAt } : l));
            return mockServer.data.likes;
        }),
    };
    return { serverClient: jest.fn(async () => client) };
});

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "Home", deviceId: "d" };
const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};

let c: typeof import("./collections-store");
let core: typeof import("../../test/fake-native").core;
let updateSettings: typeof import("../settings").updateSettings;
let useToast: typeof import("../ui/toast-store").useToast;
/** The phone's own document, as music-core keeps it. */
let documentText: string | null;

function load(settings: Record<string, unknown> = {}) {
    jest.resetModules();
    core = require("../../test/fake-native").core;
    core.reset();
    require("../../test/fake-file-system").fs.reset();
    updateSettings = require("../settings").updateSettings;
    updateSettings({ server: null, peer: false, toasts: true, ...settings });
    useToast = require("../ui/toast-store").useToast;
    documentText = null;
    core.handle("readUserLibrary", () => documentText);
    core.handle("writeUserLibrary", args => void (documentText = args.contents as string));
    c = require("./collections-store");
}

const state = () => c.useCollections.getState();
const toast = () => useToast.getState().message;
const names = () => state().playlists.map(p => p.name);
const entries = (id: string) => state().playlists.find(p => p.id === id)!.entries.map(e => e.trackId);

beforeEach(() => {
    mockServer.online = true;
    mockServer.data = { playlists: [], likes: [] };
    mockServer.failNext = null;
    jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("the phone's own playlists and likes", () => {
    it("loads, creates, renames, fills and deletes playlists", async () => {
        load();
        expect(state().status).toBe("idle");
        const loading = c.loadCollections();
        expect(state().status).toBe("loading");
        await loading;
        expect(state()).toMatchObject({ status: "ready", playlists: [], pending: 0 });

        const mix = (await c.createPlaylist("Mix"))!;
        expect(names()).toEqual(["Mix"]);
        await c.renamePlaylist(mix.id, "Road");
        expect(names()).toEqual(["Road"]);
        await c.addToPlaylist(mix.id, ["a"]);
        expect(toast()).toBe("Added to Road");
        await c.addToPlaylist(mix.id, ["b", "c"]);
        expect(toast()).toBe("Added 2 songs to Road");
        expect(entries(mix.id)).toEqual(["a", "b", "c"]);
        await c.appendToPlaylist(mix.id, ["d"]);
        expect(entries(mix.id)).toEqual(["a", "b", "c", "d"]);

        const [first] = state().playlists[0].entries;
        await c.removeFromPlaylist(mix.id, first.entryId);
        const [, third] = state().playlists[0].entries;
        await c.movePlaylistEntry(mix.id, third.entryId, 0);
        expect(entries(mix.id)).toEqual(["c", "b", "d"]);
        await flush();

        // Saved in the phone's document.
        expect(JSON.parse(documentText!).playlists[0].name).toBe("Road");
        await c.deletePlaylist(mix.id);
        expect(names()).toEqual([]);
        await c.movePlaylistEntry("gone", "x", 0);
    });

    it("likes songs, newest first, and points them at a new id", async () => {
        load();
        await c.loadCollections();
        await c.setLiked("a", true);
        await new Promise(resolve => setTimeout(resolve, 5));
        await c.setLiked("b", true);
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["b", "a"]);
        expect(state().likedIds).toEqual(new Set(["a", "b"]));
        await c.setLiked("a", false);
        expect([...state().likedIds]).toEqual(["b"]);
        await c.likeTracks([{ trackId: "z", likedAt: "2000-01-01T00:00:00Z" }]);
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["b", "z"]);
        await c.replaceTrackId("b", "b2");
        await flush();
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["b2", "z"]);
    });

    it("saves an edited playlist: removals, then moves", async () => {
        load();
        await c.loadCollections();
        const p = (await c.createPlaylist("P"))!;
        await c.addToPlaylist(p.id, ["a", "b", "c", "d"]);
        const ids = state().playlists[0].entries.map(e => e.entryId);
        const [a, b, c2, d] = ids;
        // "d" isn't shown (a deleted song): it keeps its place.
        await c.savePlaylistEdits(p.id, [a, b, c2], [c2, a]);
        expect(entries(p.id)).toEqual(["c", "a", "d"]);
        await flush();
        expect(JSON.parse(documentText!).playlists[0].entries.map((e: { trackId: string }) => e.trackId)).toEqual(["c", "a", "d"]);
        void b;
        void d;
        await c.savePlaylistEdits("gone", [], []);
    });

    it("saves edited Liked Songs: unlikes removed ones and re-times moved ones", async () => {
        load();
        documentText = JSON.stringify({
            version: 1,
            userId: "local",
            playlists: [],
            likedTracks: [
                { trackId: "a", likedAt: "2026-01-03T00:00:00.000Z" },
                { trackId: "b", likedAt: "2026-01-02T00:00:00.000Z" },
                { trackId: "c", likedAt: "2026-01-01T00:00:00.000Z" },
            ],
        });
        await c.loadCollections();
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["a", "b", "c"]);
        await c.saveLikedEdits(["a", "b", "c"], ["c", "a"]);
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["c", "a"]);
        await flush();
        expect(state().likedTracks.map(l => l.trackId)).toEqual(["c", "a"]);
    });

    it("says when a change fails, and an empty document loads as empty", async () => {
        load();
        core.handle("writeUserLibrary", () => {
            throw new Error("disk full");
        });
        await c.loadCollections();
        expect(await c.createPlaylist("X")).toBeNull();
        expect(toast()).toBe("Couldn't create the playlist");
        await c.setLiked("a", true);
        expect(toast()).toBe("Couldn't like the song");
        expect(state().likedTracks).toEqual([]);
        await c.setLiked("a", false);
        expect(toast()).toBe("Couldn't unlike the song");
    });

    it("shows an error when nothing could be loaded, but keeps what it had", async () => {
        load();
        core.handle("readUserLibrary", () => {
            throw new Error("broken");
        });
        await c.loadCollections();
        expect(state().status).toBe("error");
        load();
        await c.loadCollections();
        core.handle("readUserLibrary", () => {
            throw new Error("broken");
        });
        c.switchCollections();
        await flush();
        expect(state().status).toBe("error");
    });

    it("doesn't let a refresh undo changes still being written", async () => {
        load();
        await c.loadCollections();
        let release!: () => void;
        core.handle("writeUserLibrary", args => new Promise<void>(resolve => (release = () => ((documentText = args.contents as string), resolve()))));
        const creating = c.createPlaylist("Slow");
        await flush();
        await c.loadCollections();
        // The refresh during the write changed nothing.
        expect(state().status).toBe("ready");
        release();
        await creating;
        expect(names()).toEqual(["Slow"]);
    });

    it("drops a refresh that finishes after a change started", async () => {
        load();
        let answer!: (text: string | null) => void;
        core.handle("readUserLibrary", () => new Promise(resolve => (answer = resolve)));
        const loading = c.loadCollections();
        await flush();
        core.handle("readUserLibrary", () => documentText);
        const creating = c.createPlaylist("New");
        answer(null);
        await loading;
        await creating;
        await flush();
        expect(names()).toEqual(["New"]);
    });

    it("forgets everything, and has no server store", async () => {
        load();
        await c.loadCollections();
        await c.createPlaylist("A");
        expect(c.serverStore()).toBeNull();
        c.forgetCollections();
        expect(state()).toMatchObject({ status: "idle", playlists: [], pending: 0 });
        await c.syncCollections();
        expect(names()).toEqual(["A"]);
        expect(c.localUserStore().userId).toBe(c.LOCAL_USER_ID);
    });
});

describe("with a server", () => {
    it("uses the server's playlists, queueing changes while it's away", async () => {
        load({ server });
        await c.loadCollections();
        expect(c.serverStore()?.userId).toBe("srv");
        const p = (await c.createPlaylist("Shared"))!;
        expect(mockServer.data.playlists.map(x => x.name)).toEqual(["Shared"]);

        mockServer.online = false;
        await c.addToPlaylist(p.id, ["a"]);
        expect(state().pending).toBe(1);
        expect(entries(p.id)).toEqual(["a"]);

        mockServer.online = true;
        await c.syncCollections();
        expect(state().pending).toBe(0);
        expect(mockServer.data.playlists[0].entries.map(e => e.trackId)).toEqual(["a"]);
    });

    it("loads again even when sending queued changes fails", async () => {
        load({ server });
        await c.loadCollections();
        const store = c.serverStore()!;
        jest.spyOn(store, "flush").mockRejectedValueOnce(new Error("boom"));
        await c.syncCollections();
        expect(console.warn).toHaveBeenCalledWith("Couldn't send offline changes: Error: boom");
        expect(state().status).toBe("ready");
    });

    it("makes a new store for another server", async () => {
        load({ server });
        const first = c.serverStore();
        expect(c.serverStore()).toBe(first);
        updateSettings({ server: { ...server, serverId: "other" } });
        expect(c.serverStore()).not.toBe(first);
    });

    it("explains a server too old to reorder Liked Songs", async () => {
        load({ server });
        mockServer.data.likes = [
            { trackId: "a", likedAt: "2026-01-02T00:00:00.000Z" },
            { trackId: "b", likedAt: "2026-01-01T00:00:00.000Z" },
        ];
        await c.loadCollections();
        const { ApiError } = require("@music/api-client");
        mockServer.failNext = new ApiError("notFound", "no route");
        await c.saveLikedEdits(["a", "b"], ["b", "a"]);
        expect(toast()).toBe("Update the server from the desktop app to reorder Liked Songs");
        // Back to the server's order before trying again.
        await flush();
        mockServer.failNext = new ApiError("unauthorized", "no");
        await c.saveLikedEdits(["a", "b"], ["b", "a"]);
        expect(toast()).toBe("Couldn't save Liked Songs");
    });
});

describe("syncing with devices directly", () => {
    it("reads and changes the shared log", async () => {
        load({ peer: true });
        let name = "Theirs";
        const playlist = () => ({ id: "p", name, entries: [], createdAt: "x", updatedAt: "x" });
        core.handle("peerDocument", () => ({ playlists: [playlist()], likedTracks: [], deletedSongs: [] }));
        core.handle("peerRun", args => {
            expect(args.command).toEqual({ type: "renamePlaylist", playlistId: "p", name: "Ours" });
            name = "Ours";
            return playlist();
        });
        await c.loadCollections();
        expect(names()).toEqual(["Theirs"]);
        expect(c.serverStore()).toBeNull();
        await c.renamePlaylist("p", "Ours");
        expect(names()).toEqual(["Ours"]);
    });
});
