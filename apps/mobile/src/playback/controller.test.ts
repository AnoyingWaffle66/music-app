import type { Track } from "@music/shared-types";
import { FakePlaylist } from "../../test/fake-audio";
import { readJson, writeJson } from "../platform/storage";
import { settings, updateSettings } from "../settings";
import { useToast } from "../ui/toast-store";
import { PlayerController } from "./controller";


/** Songs on the phone (play at once) and ones that can't be fetched. */
const mockSongs = { local: new Set<string>(), failing: new Set<string>(), pending: new Map<string, () => void>(), dir: "", filesChanged: () => {} };
jest.mock("./song-cache", () => ({
    localSong: (track: { id: string }) => (mockSongs.local.has(track.id) ? `file:///${mockSongs.dir}${track.id}` : null),
    // The app's own player is made on import, before `mockSongs` is.
    onSongFilesChanged: (listener: () => void) => mockSongs && (mockSongs.filesChanged = listener),
    ensureSong: jest.fn((track: { id: string }) => {
        if (mockSongs.failing.has(track.id)) return Promise.reject(new Error("offline"));
        if (mockSongs.local.has(track.id)) return Promise.resolve(`file:///${mockSongs.dir}${track.id}`);
        return new Promise(resolve => mockSongs.pending.set(track.id, () => {
            mockSongs.local.add(track.id);
            resolve(`file:///${track.id}`);
        }));
    }),
}));
// Volume normalization has its own tests (equalizer.test.ts): here it lets songs play as they are.
const mockEqualizer = {
    measureSoon: jest.fn((_tracks: Track[]) => {}),
    readyToPlay: jest.fn(async (_track: Track, uri: string) => uri),
};
jest.mock("./equalizer", () => ({
    measureSoon: (tracks: Track[]) => mockEqualizer.measureSoon(tracks),
    readyToPlay: (track: Track, uri: string) => mockEqualizer.readyToPlay(track, uri),
}));
const mockCovers = { cover: null as string | null };
jest.mock("./covers", () => ({ ensureCover: jest.fn(async () => mockCovers.cover) }));

const song = (id: string): Track => ({ id, title: `Song ${id}`, artist: "Band", album: "LP", duration: 200, sourceId: "s", uri: `/m/${id}.mp3` });
const songs = ["a", "b", "c", "d"].map(song);
const source = { kind: "library", name: "All Songs" } as const;
const toast = () => useToast.getState().message;

/** Settles promises (fetches, seeks) without moving the clock. */
const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

let player: PlayerController;
beforeEach(() => {
    jest.useFakeTimers({ now: 1_000_000 });
    FakePlaylist.all = [];
    FakePlaylist.failRelease = false;
    mockSongs.local = new Set(songs.map(s => s.id));
    mockSongs.failing.clear();
    mockSongs.dir = "";
    mockSongs.pending.clear();
    mockCovers.cover = null;
    mockEqualizer.measureSoon.mockClear();
    mockEqualizer.readyToPlay.mockReset().mockImplementation(async (_track, uri) => uri);
    updateSettings({ shuffle: false, looping: false, repeatOne: false, toasts: true });
    useToast.setState({ message: null, id: 0 });
    player = new PlayerController();
});
afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
});

async function start(index = 0, tracks = songs) {
    await player.playSource(source, tracks, index);
    return FakePlaylist.last;
}

describe("loading and the window around the current song", () => {
    it("plays a source's song with its neighbours lined up for the lock screen", async () => {
        const listener = jest.fn();
        player.subscribe(listener);
        const pl = await start(1);
        expect(pl.uris).toEqual(["file:///a", "file:///b", "file:///c"]);
        expect(pl.currentIndex).toBe(1);
        expect(pl.playing).toBe(true);
        expect(pl.lockScreen).toEqual([true, undefined, { showNextTrack: true, showPreviousTrack: true }]);
        expect(pl.metadata[0]).toEqual({ title: "Song b", artist: "Band", albumTitle: "LP" });
        expect(player.getSnapshot()).toMatchObject({ track: songs[1], playing: true, loading: false, next: songs[2], previous: songs[0], source });
        expect(listener).toHaveBeenCalled();
    });

    it("shows the cover on the lock screen once it's found, if the song is still playing", async () => {
        mockCovers.cover = "file:///cover.jpg";
        const pl = await start(0);
        await flush();
        expect(pl.metadata[pl.metadata.length - 1]).toMatchObject({ title: "Song a", artworkUrl: "file:///cover.jpg" });
    });

    it("fetches neighbours that aren't on the phone, adding them once they are", async () => {
        mockSongs.local.delete("b");
        const pl = await start(0);
        expect(pl.uris).toEqual(["file:///a"]);
        mockSongs.pending.get("b")!();
        await flush();
        expect(pl.uris).toEqual(["file:///a", "file:///b"]);
    });

    it("lines the neighbours up again when their files move, leaving the playing song alone", async () => {
        const pl = await start(1);
        mockSongs.dir = "kept/";
        mockSongs.filesChanged();
        expect(pl.uris).toEqual(["file:///kept/a", "file:///b", "file:///kept/c"]);
        expect(pl.currentIndex).toBe(1);
        // One that was removed leaves the window.
        mockSongs.local.delete("c");
        mockSongs.filesChanged();
        expect(pl.uris).toEqual(["file:///kept/a", "file:///b"]);
    });

    it("shows a spinner while the song itself is fetched, and a newer pick wins", async () => {
        mockSongs.local.delete("a");
        const first = player.playSource(source, songs, 0);
        expect(player.getSnapshot()).toMatchObject({ track: songs[0], loading: true });
        // Picking another song before the first arrives.
        await player.select(2);
        mockSongs.pending.get("a")!();
        await first;
        expect(player.getSnapshot().track).toBe(songs[2]);
        expect(FakePlaylist.last.uris).toContain("file:///c");
        expect(FakePlaylist.last.uris).not.toContain("file:///a");
    });

    it("skips songs that can't be fetched, saying how many", async () => {
        mockSongs.failing = new Set(["a", "b"]);
        jest.spyOn(console, "warn").mockImplementation(() => {});
        await start(0);
        expect(player.getSnapshot().track).toBe(songs[2]);
        expect(toast()).toBe("Skipped 2 songs that aren't on this phone.");
    });

    it("says when one song was skipped", async () => {
        mockSongs.failing = new Set(["a"]);
        jest.spyOn(console, "warn").mockImplementation(() => {});
        await start(0);
        expect(toast()).toBe("Skipped a song that isn't on this phone.");
    });

    it("gives up when nothing can be fetched", async () => {
        mockSongs.failing = new Set(songs.map(s => s.id));
        jest.spyOn(console, "warn").mockImplementation(() => {});
        await start(0);
        expect(toast()).toBe("Couldn't play “Song d”: it isn't on this phone and the server can't be reached.");
        expect(player.getSnapshot()).toMatchObject({ loading: false, playing: false });
    });

    it("drops a failed fetch that's no longer wanted", async () => {
        mockSongs.local.delete("a");
        jest.spyOn(console, "warn").mockImplementation(() => {});
        const { ensureSong } = jest.requireMock("./song-cache");
        let fail!: (e: Error) => void;
        ensureSong.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
        const first = player.playSource(source, songs, 0);
        await player.select(1);
        fail(new Error("offline"));
        await first;
        expect(player.getSnapshot().track).toBe(songs[1]);
        expect(toast()).toBeNull();
    });

    it("plays an empty queue as nothing", async () => {
        await player.playSource(null, [], 0);
        expect(player.getSnapshot()).toMatchObject({ track: null, loading: false });
        player.play();
        expect(FakePlaylist.all).toHaveLength(0);
    });

    it("keeps the next song out while stopping after this one, and puts it back after", async () => {
        const pl = await start(1);
        player.setSleep({ kind: "endOfSong" });
        expect(pl.uris).toEqual(["file:///a", "file:///b"]);
        player.setSleep({ kind: "off" });
        expect(pl.uris).toEqual(["file:///a", "file:///b", "file:///c"]);
    });

    it("plays shuffled from a random song", async () => {
        jest.spyOn(Math, "random").mockReturnValue(0.99);
        await player.playShuffled(source, songs);
        expect(settings().shuffle).toBe(true);
        expect(player.getSnapshot().shuffle).toBe(true);
        expect(player.getSnapshot().track).toBe(songs[3]);
    });
});

describe("controls", () => {
    it("shows play and pause at once, until the player says otherwise", async () => {
        const pl = await start(0);
        pl.status({ playing: true, currentTime: 12 });
        player.pause();
        // Where the sound stopped, not the last tick.
        pl.currentTime = 13;
        expect(player.getSnapshot()).toMatchObject({ playing: false });
        player.toggle();
        expect(player.getSnapshot().playing).toBe(true);
        expect(pl.calls.filter(c => c === "play")).toHaveLength(2);
        // The player never confirms: the tap stops being shown.
        pl.playing = false;
        pl.status({ playing: false, currentTime: 13 });
        jest.advanceTimersByTime(1500);
        expect(player.getSnapshot().playing).toBe(false);
    });

    it("shows where a pause stopped", async () => {
        const pl = await start(0);
        pl.status({ playing: true, currentTime: 40 });
        pl.currentTime = 41.5;
        player.pause();
        expect(player.getSnapshot().position).toBe(41.5);
        pl.status({ playing: false, currentTime: 41.5 });
        expect(player.getSnapshot()).toMatchObject({ playing: false, position: 41.5 });
    });

    it("moves the position on from when a playing status arrived", async () => {
        const pl = await start(0);
        pl.status({ playing: true, currentTime: 10 });
        jest.advanceTimersByTime(1500);
        expect(player.getSnapshot()).toMatchObject({ position: 10, positionAt: 1_000_000, duration: 200 });
        pl.status({ playing: true, currentTime: 11, duration: 0 });
        // No native duration yet: the library's.
        expect(player.getSnapshot().duration).toBe(200);
    });

    it("pausing while a song loads stops it from playing", async () => {
        mockSongs.local.delete("a");
        void player.playSource(source, songs, 0);
        player.toggle();
        expect(player.getSnapshot().playing).toBe(false);
    });

    it("goes to the next song within the window, or pauses at the end", async () => {
        const pl = await start(2);
        await player.next();
        expect(player.getSnapshot().track).toBe(songs[3]);
        expect(pl.calls).toContain("skipTo 2");
        expect(pl.uris).toEqual(["file:///c", "file:///d"]);
        await player.next();
        expect(player.getSnapshot().track).toBe(songs[3]);
        expect(pl.playing).toBe(false);
    });

    it("loads a song that isn't in the window", async () => {
        await start(0);
        await player.select(3);
        expect(FakePlaylist.last.uris).toEqual(["file:///c", "file:///d"]);
        await player.select(99);
        expect(player.getSnapshot().track).toBe(songs[3]);
    });

    it("goes back to the start of the song first, then to the one before", async () => {
        const pl = await start(1);
        pl.status({ playing: true, currentTime: 30 });
        await player.previous();
        expect(pl.currentTime).toBe(0);
        expect(player.getSnapshot().track).toBe(songs[1]);
        await player.previous({ restart: false });
        expect(player.getSnapshot().track).toBe(songs[0]);
        // Nothing before the first song: back to its start.
        pl.currentTime = 50;
        await player.previous({ restart: false });
        expect(pl.currentTime).toBe(0);
        expect(player.getSnapshot().track).toBe(songs[0]);
    });

    it("seeks, showing the new spot at once", async () => {
        const pl = await start(0);
        await player.seek(-5);
        expect(pl.currentTime).toBe(0);
        await player.seek(75);
        expect(player.getSnapshot().position).toBe(75);
        pl.status({ playing: true, currentTime: 75.4 });
        jest.advanceTimersByTime(1500);
        expect(player.getSnapshot().position).toBe(75.4);
    });

    it("seeks nowhere without a player", async () => {
        await expect(player.seek(5)).resolves.toBeUndefined();
    });

    it("cycles repeat: whole queue, this song, off", async () => {
        const pl = await start(3);
        expect(player.getSnapshot().next).toBeNull();
        player.cycleRepeat();
        expect(player.getSnapshot()).toMatchObject({ looping: true, repeatOne: false, next: songs[0] });
        expect(settings().looping).toBe(true);
        player.cycleRepeat();
        expect(player.getSnapshot().repeatOne).toBe(true);
        expect(pl.loop).toBe("single");
        expect(settings().repeatOne).toBe(true);
        // Stopping after this song wins over repeating it.
        player.setSleep({ kind: "endOfSong" });
        expect(pl.loop).toBe("none");
        player.setSleep({ kind: "off" });
        player.cycleRepeat();
        expect(player.getSnapshot()).toMatchObject({ looping: false, repeatOne: false });
        expect(pl.loop).toBe("none");
    });

    it("cycles repeat before anything plays", () => {
        player.cycleRepeat();
        expect(player.getSnapshot().looping).toBe(true);
    });

    it("loops back to the last song from the first when looping", async () => {
        updateSettings({ looping: true });
        player = new PlayerController();
        const pl = await start(0);
        expect(player.getSnapshot().previous).toBe(songs[3]);
        expect(pl.uris).toEqual(["file:///d", "file:///a", "file:///b"]);
    });

    it("plays queued songs first, and goes back to the source's song from one", async () => {
        const pl = await start(0);
        player.enqueue(song("q"));
        expect(toast()).toBe("Added to the queue");
        mockSongs.local.add("q");
        player.enqueueNext(song("r"));
        expect(toast()).toBe("Plays next");
        expect(player.getSnapshot().next?.id).toBe("r");
        const moving = player.next();
        // "r" isn't on the phone yet: loaded on its own.
        expect(player.getSnapshot()).toMatchObject({ loading: true });
        mockSongs.pending.get("r")!();
        await moving;
        expect(player.getSnapshot().track?.id).toBe("r");
        expect(player.getSnapshot().previous).toBe(songs[0]);
        void pl;
    });

    it("edits the queue", async () => {
        mockSongs.local.add("q1").add("q2");
        await start(0);
        player.enqueue(song("q1"));
        player.enqueue(song("q2"));
        const entries = () => player.queue.getPriorityEntries().map(e => e.track.id);
        const [q1] = player.queue.getPriorityEntries();
        player.moveQueued(q1.entryId, 1);
        expect(entries()).toEqual(["q2", "q1"]);
        player.removeQueued(q1.entryId);
        expect(entries()).toEqual(["q2"]);
        player.removeQueued("nope");
        player.moveQueued("nope", 0);
        player.queueUpcoming(2, 0);
        expect(entries()).toEqual(["c", "q2"]);
        player.queueUpcoming(99, 0);
        player.moveUpcoming(0, 1);
        expect(player.queue.getTracks().map(t => t.id)).toEqual(["a", "d", "b"]);
        player.removeUpcoming(1);
        expect(player.queue.getTracks().map(t => t.id)).toEqual(["a", "b"]);
        player.moveUpcoming(5, 6);
        player.removeUpcoming(9);
        await player.playQueued(player.queue.getPriorityEntries()[1].entryId);
        expect(player.getSnapshot().track?.id).toBe("q2");
        await player.playQueued("nope");
    });
});

describe("following the native player", () => {
    it("ignores events about a window that's gone", async () => {
        const pl = await start(1);
        pl.status({ trackCount: 1, playing: true, currentTime: 99 });
        pl.status({ currentIndex: 0, playing: true, currentTime: 99 });
        expect(player.getSnapshot().position).toBe(0);
    });

    it("follows the next song when one ends, or the lock screen's buttons", async () => {
        const pl = await start(1);
        pl.currentIndex = 2;
        pl.status({ playing: true });
        expect(player.getSnapshot().track).toBe(songs[2]);
        expect(pl.uris).toEqual(["file:///b", "file:///c", "file:///d"]);
        pl.currentIndex = 0;
        pl.status({ playing: true });
        expect(player.getSnapshot().track).toBe(songs[1]);
    });

    it("plays the queue's song when the player is out of step", async () => {
        const pl = await start(1);
        // Something else entirely sits at index 0.
        pl.sources[0] = { uri: "file:///x" };
        (player as unknown as { windowIds: string[] }).windowIds[0] = "x";
        pl.currentIndex = 0;
        pl.status({ playing: true });
        await flush();
        expect(FakePlaylist.last.uris).toContain("file:///b");
        expect(player.getSnapshot().track).toBe(songs[1]);
    });

    it("moves on when the last song in the window ends before the next is ready", async () => {
        mockSongs.local.delete("c");
        const pl = await start(1);
        pl.status({ playing: true, currentTime: 100 });
        pl.playing = false;
        pl.status({ playing: false, currentTime: 199.8, duration: 200 });
        expect(player.getSnapshot()).toMatchObject({ track: songs[2], loading: true });
    });

    it("stops after this song when asked to", async () => {
        const pl = await start(1);
        player.setSleep({ kind: "endOfSong" });
        pl.status({ playing: true, currentTime: 100 });
        pl.status({ playing: false, currentTime: 200, duration: 200 });
        await flush();
        expect(player.getSnapshot()).toMatchObject({ track: songs[2], playing: false, sleep: { kind: "off" } });
    });

    it("stops after the last song with nothing to follow", async () => {
        const pl = await start(3);
        player.setSleep({ kind: "endOfSong" });
        pl.status({ playing: true, currentTime: 100 });
        pl.status({ playing: false, currentTime: 200, duration: 200 });
        expect(player.getSnapshot()).toMatchObject({ track: songs[3], sleep: { kind: "off" } });
    });

    it("ignores events while loading", async () => {
        const pl = await start(0);
        mockSongs.local.delete("c");
        void player.select(2);
        pl.status({ playing: true, currentTime: 50 });
        expect(player.getSnapshot()).toMatchObject({ loading: true, position: 0 });
    });
});

describe("a stuck native player", () => {
    it("makes a new player when one never starts, then gives up on the song", async () => {
        jest.spyOn(console, "warn").mockImplementation(() => {});
        const first = await start(0);
        first.status({ playing: true, isBuffering: true, currentTime: 0 });
        jest.advanceTimersByTime(6000);
        await flush();
        expect(first.destroyed).toBe(true);
        const second = FakePlaylist.last;
        expect(second).not.toBe(first);
        expect(second.playing).toBe(true);

        jest.advanceTimersByTime(6000);
        await flush();
        expect(toast()).toBe("Couldn't play “Song a”.");
        expect(player.getSnapshot().playing).toBe(false);
    });

    it("leaves a player that started alone", async () => {
        const pl = await start(0);
        pl.status({ playing: true, isBuffering: false, currentTime: 1 });
        jest.advanceTimersByTime(6000);
        expect(FakePlaylist.all).toHaveLength(1);
    });

    it("forgets a rebuild once the new player plays, and survives a failed release", async () => {
        jest.spyOn(console, "warn").mockImplementation(() => {});
        FakePlaylist.failRelease = true;
        await start(0, [songs[0]]);
        jest.advanceTimersByTime(6000);
        await flush();
        const second = FakePlaylist.last;
        expect(console.warn).toHaveBeenCalledWith("Couldn't release the old player:", expect.any(Error));
        second.status({ playing: true, isBuffering: false, currentTime: 2 });
        player.pause();
        player.play();
        second.status({ playing: true, isBuffering: true, currentTime: 2 });
        jest.advanceTimersByTime(6000);
        await flush();
        // Rebuilt again rather than given up on.
        expect(FakePlaylist.all).toHaveLength(3);
    });

    it("replaces a player that hit an error at once, playing the song from where its file is now", async () => {
        jest.spyOn(console, "warn").mockImplementation(() => {});
        const first = await start(0);
        first.status({ playing: true, currentTime: 199 });
        // The next song's file is gone from where it was: the player moves on to it, and fails.
        mockSongs.dir = "kept/";
        first.skipTo(1);
        first.playing = false;
        first.status({ error: { message: "Source error" } } as never);
        await flush();
        expect(first.destroyed).toBe(true);
        const second = FakePlaylist.last;
        expect(second).not.toBe(first);
        expect(second.uris).toContain("file:///kept/b");
        expect(second.playing).toBe(true);
        expect(player.getSnapshot().track).toBe(songs[1]);

        // A late event of the old player changes nothing.
        first.status({ error: { message: "Source error" } } as never);
        await flush();
        expect(FakePlaylist.last).toBe(second);
    });

    it("gives up on a song that fails in a new player too, and plays another in a third", async () => {
        jest.spyOn(console, "warn").mockImplementation(() => {});
        const first = await start(0);
        first.status({ playing: false, error: { message: "Source error" } } as never);
        await flush();
        const second = FakePlaylist.last;
        second.status({ playing: false, error: { message: "Source error" } } as never);
        await flush();
        expect(toast()).toBe("Couldn't play “Song a”.");
        expect(FakePlaylist.last).toBe(second);

        await player.next();
        expect(FakePlaylist.last).not.toBe(second);
        expect(FakePlaylist.last.playing).toBe(true);
        expect(player.getSnapshot().track).toBe(songs[1]);
    });

    it("waits for play to replace a player that failed while paused", async () => {
        const first = await start(0);
        first.currentTime = 30;
        first.status({ playing: true, currentTime: 30 });
        player.pause();
        first.status({ playing: false, currentTime: 30, error: { message: "Source error" } } as never);
        await flush();
        expect(FakePlaylist.all).toHaveLength(1);
        player.play();
        await flush();
        expect(FakePlaylist.all).toHaveLength(2);
        expect(FakePlaylist.last.playing).toBe(true);
        expect(FakePlaylist.last.calls).toContain("seek 30");
    });

    it("doesn't check after a pause", async () => {
        await start(0);
        player.pause();
        jest.advanceTimersByTime(6000);
        expect(FakePlaylist.all).toHaveLength(1);
    });
});

describe("sleep timer", () => {
    it("pauses at the set time", async () => {
        const pl = await start(0);
        pl.status({ playing: true, currentTime: 1 });
        player.setSleep({ kind: "at", endsAt: Date.now() + 60_000 });
        expect(player.getSnapshot().sleep.kind).toBe("at");
        jest.advanceTimersByTime(60_000);
        expect(pl.playing).toBe(false);
        expect(player.getSnapshot().sleep).toEqual({ kind: "off" });
    });

    it("pauses on a status event past the time when timers lag", async () => {
        const pl = await start(0);
        player.setSleep({ kind: "at", endsAt: Date.now() + 60_000 });
        jest.setSystemTime(Date.now() + 61_000);
        pl.status({ playing: true });
        expect(pl.playing).toBe(false);
        expect(player.getSnapshot().sleep.kind).toBe("off");
    });

    it("replaces an earlier timer", async () => {
        const pl = await start(0);
        player.setSleep({ kind: "at", endsAt: Date.now() + 1000 });
        player.setSleep({ kind: "off" });
        jest.advanceTimersByTime(5000);
        expect(pl.playing).toBe(true);
    });
});

describe("removing songs", () => {
    it("takes an upcoming song out", async () => {
        const pl = await start(0);
        player.removeTrack("b");
        expect(player.queue.getTracks().map(t => t.id)).toEqual(["a", "c", "d"]);
        expect(pl.uris).toEqual(["file:///a", "file:///c"]);
        player.removeTrack("zzz");
    });

    it("plays the next song in place of the current one", async () => {
        await start(0);
        player.removeTrack("a");
        await flush();
        expect(player.getSnapshot()).toMatchObject({ track: songs[1], playing: true });
    });

    it("stops when the last song goes", async () => {
        const pl = await start(0, [songs[0]]);
        player.removeTrack("a");
        expect(player.getSnapshot().track).toBeNull();
        expect(pl.uris).toEqual([]);
        jest.advanceTimersByTime(1500);
        expect(player.getSnapshot().playing).toBe(false);
    });

    it("stops showing it as playing at once when the last song goes", async () => {
        await start(0, [songs[0]]);
        player.removeTrack("a");
        expect(player.getSnapshot()).toMatchObject({ track: null, playing: false });
    });

    it("empties everything after signing out", async () => {
        const pl = await start(0);
        player.reset();
        expect(player.getSnapshot().track).toBeNull();
        expect(pl.uris).toEqual([]);
        expect(readJson("music-playback", "unset")).toBeNull();
    });
});

describe("saving and restoring", () => {
    const byId = new Map(songs.map(s => [s.id, s]));

    it("saves the queue a moment after a change", async () => {
        const pl = await start(1);
        player.enqueue(song("a"));
        pl.status({ playing: true, currentTime: 33 });
        jest.advanceTimersByTime(2000);
        expect(readJson("music-playback", null)).toEqual({
            trackIds: ["a", "b", "c", "d"],
            index: 1,
            source,
            shuffleOrder: null,
            shuffleRecipe: null,
            priorityIds: ["a"],
            currentPriorityId: null,
            position: 33,
        });
    });

    it("restores the saved queue, paused, and plays from where it was", async () => {
        writeJson("music-playback", { trackIds: ["a", "b"], index: 1, source, shuffleOrder: null, priorityIds: ["c", "gone"], currentPriorityId: null, position: 42 });
        player.restore(byId);
        expect(player.getSnapshot()).toMatchObject({ track: songs[1], playing: false, position: 42 });
        expect(player.queue.getPriorityEntries().map(e => e.track.id)).toEqual(["c"]);
        player.play();
        await flush();
        expect(FakePlaylist.last.currentTime).toBe(42);
        // Already playing: a second restore changes nothing.
        player.restore(new Map());
        expect(player.getSnapshot().track).toBe(songs[1]);
    });

    it("saves how the shuffle was made, and restores it", async () => {
        updateSettings({ shuffle: true });
        await start(0);
        player.setShuffle(true);
        jest.advanceTimersByTime(2000);
        const saved = readJson<{ shuffleRecipe: { baseIds: string[] } | null }>("music-playback", { shuffleRecipe: null });
        expect(saved.shuffleRecipe?.baseIds.sort()).toEqual(["a", "b", "c", "d"]);

        const again = new PlayerController();
        again.restore(byId);
        expect(again.queue.getShuffleRecipe()?.baseIds.sort()).toEqual(["a", "b", "c", "d"]);
    });

    it("ignores a saved shuffle recipe it can't read", () => {
        writeJson("music-playback", { trackIds: ["a", "b"], index: 0, source: null, shuffleOrder: [1, 0], shuffleRecipe: { nonsense: true }, priorityIds: [], currentPriorityId: null, position: 0 });
        updateSettings({ shuffle: true });
        player.restore(byId);
        expect(player.getSnapshot().track).toBe(songs[1]);
        expect(player.queue.getShuffleRecipe()).toBeNull();
    });

    it("restores a queued song that was playing", () => {
        writeJson("music-playback", { trackIds: ["a"], index: 0, source: null, shuffleOrder: null, priorityIds: [], currentPriorityId: "c", position: 0 });
        player.restore(byId);
        expect(player.getSnapshot().track).toBe(songs[2]);
    });

    it("restores nothing when a saved song is gone, or nothing was saved", () => {
        player.restore(byId);
        expect(player.getSnapshot().track).toBeNull();
        writeJson("music-playback", { trackIds: [], index: 0, source: null, shuffleOrder: null, priorityIds: [], currentPriorityId: null, position: 0 });
        player.restore(byId);
        writeJson("music-playback", { trackIds: ["a", "zzz"], index: 0, source: null, shuffleOrder: null, priorityIds: [], currentPriorityId: null, position: 0 });
        player.restore(byId);
        expect(player.getSnapshot().track).toBeNull();
    });
});

describe("volume normalization", () => {
    it("has the songs either side measured, and those fetched ahead once they're here", async () => {
        mockSongs.local = new Set(["b"]);
        await start(1);
        expect(mockEqualizer.measureSoon).toHaveBeenCalledWith([songs[2], songs[0]]);
        mockEqualizer.measureSoon.mockClear();
        mockSongs.pending.get("c")!();
        await flush();
        expect(mockEqualizer.measureSoon).toHaveBeenCalledWith([songs[2]]);
    });

    it("plays what readying the song hands back", async () => {
        mockEqualizer.readyToPlay.mockImplementation(async (track, uri) => (track.id === "a" ? "file:///measured-a" : uri));
        const pl = await start(0);
        expect(mockEqualizer.readyToPlay).toHaveBeenCalledWith(songs[0], "file:///a");
        expect(pl.uris[0]).toBe("file:///measured-a");
    });

    it("drops a song that was skipped while it was readied", async () => {
        let release!: () => void;
        mockEqualizer.readyToPlay.mockImplementationOnce(
            (_track, uri) => new Promise(resolve => (release = () => resolve(uri))),
        );
        const first = player.playSource(source, songs, 0);
        await flush();
        await start(2);
        release();
        await first;
        expect(player.getSnapshot().track).toBe(songs[2]);
    });
});

describe("taking over another device's queue", () => {
    it("restores its queue, shuffle and queued songs, and plays on from where it was", async () => {
        updateSettings({ shuffle: false });
        await player.takeOver(
            { tracks: songs, mainIndex: 1, source, priority: [songs[3]], current: null, shuffleEnabled: true, shuffleOrder: [2, 0, 1, 3], recipe: null },
            42,
        );
        await flush();
        expect(settings().shuffle).toBe(true);
        expect(player.getSnapshot()).toMatchObject({ track: songs[0], shuffle: true, playing: true });
        expect(player.queue.getPriorityEntries().map(e => e.track.id)).toEqual(["d"]);
        expect(FakePlaylist.last.currentTime).toBe(42);
        // Saved like any change.
        jest.advanceTimersByTime(2000);
        expect(readJson<{ shuffleOrder: number[] }>("music-playback", { shuffleOrder: [] }).shuffleOrder).toEqual([2, 0, 1, 3]);
    });

    it("starts a song near its beginning from the start", async () => {
        await player.takeOver({ tracks: songs, mainIndex: 0, source, priority: [], current: null, shuffleEnabled: false, shuffleOrder: null, recipe: null }, 0.8);
        await flush();
        expect(FakePlaylist.last.currentTime).toBe(0);
    });
});

describe("sharing playback", () => {
    it("reports what plays", async () => {
        expect(player.status()).toEqual({ trackId: null, playing: false, position: 0, duration: 0 });
        const pl = await start(1);
        pl.status({ playing: true, currentTime: 5 });
        jest.advanceTimersByTime(1500);
        expect(player.status()).toEqual({ trackId: "b", playing: true, position: 5, duration: 200 });
        expect(player.report()).toMatchObject({
            trackId: "b",
            queue: { source, trackIds: ["a", "b", "c", "d"], index: 1, priorityIds: [], fromPriority: false, shuffled: false, shuffle: null },
        });
        expect(player.queueVersion()).toBe(player.queue.getVersion());
    });

    it("stops telling a listener after it unsubscribes", async () => {
        const listener = jest.fn();
        const unsubscribe = player.subscribe(listener);
        unsubscribe();
        await start(0);
        expect(listener).not.toHaveBeenCalled();
    });
});
