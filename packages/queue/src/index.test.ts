import type { PlaybackSource, Track } from "@music/shared-types";
import { describe, expect, it } from "vitest";
import { PlaybackQueue } from "./index";

function track(id: string): Track {
    return { id, title: id.toUpperCase(), sourceId: "local", uri: `/m/${id}.mp3` };
}

const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(track);
const source = { kind: "library" } as unknown as PlaybackSource;

/**
 * A shuffle seed that happens to rotate two or three tracks, [x, y, z] →
 * [y, z, x], which keeps the expected orders easy to follow.
 */
const rotate = 0;

const ids = (tracks: (Track | null)[]) => tracks.map(t => t?.id ?? null);

function queueOf(tracks: Track[], start = 0) {
    const queue = new PlaybackQueue();
    queue.setMain(tracks, start, source);
    return queue;
}

describe("setMain", () => {
    it("selects the start track, clamped into range", () => {
        const queue = new PlaybackQueue();
        expect(queue.getCurrentTrack()).toBeNull();
        expect(queue.getSource()).toBeNull();

        queue.setMain([a, b, c], 5, source);
        expect(queue.getCurrentIndex()).toBe(2);
        expect(queue.getSource()).toBe(source);
        expect(queue.getMainTrack()).toBe(c);

        queue.setMain([a, b, c], -3, source);
        expect(queue.getCurrentIndex()).toBe(0);

        queue.setMain([], 0, null);
        expect(queue.getCurrentIndex()).toBe(-1);
        expect(queue.getCurrentTrack()).toBeNull();
        expect(queue.getMainTrack()).toBeNull();
    });

    it("keeps queued tracks but drops a playing priority track", () => {
        const queue = queueOf([a, b]);
        queue.enqueue(c);
        queue.enqueue(d);
        queue.next();
        expect(queue.isPlayingFromPriority()).toBe(true);

        queue.setMain([e], 0, source);
        expect(queue.isPlayingFromPriority()).toBe(false);
        expect(queue.getCurrentTrack()).toBe(e);
        expect(ids(queue.getPriorityEntries().map(entry => entry.track))).toEqual(["d"]);
    });

    it("shuffles everything after the selected track when shuffle is on", () => {
        const queue = new PlaybackQueue();
        queue.setShuffle(true, rotate);
        queue.setMain([a, b, c, d], 1, source);
        expect(queue.getCurrentTrack()).toBe(b);
        expect(queue.getCurrentIndex()).toBe(0);
        expect(new Set(ids(queue.getTracks()))).toEqual(new Set(["a", "b", "c", "d"]));
        expect(queue.getOriginalTracks()).toEqual([a, b, c, d]);
        expect(queue.getShuffleOrder()?.[0]).toBe(1);
    });

    it("bumps the version on every change", () => {
        const queue = new PlaybackQueue();
        const v = queue.getVersion();
        queue.setMain([a], 0, source);
        expect(queue.getVersion()).toBeGreaterThan(v);
    });
});

describe("next and previous", () => {
    it("walks the main queue and loops by default", () => {
        const queue = queueOf([a, b, c]);
        expect(queue.isLooping()).toBe(true);
        expect(ids([queue.next(), queue.next(), queue.next()])).toEqual(["b", "c", "a"]);
        expect(ids([queue.previous(), queue.previous()])).toEqual(["c", "b"]);
    });

    it("stops at either end when not looping", () => {
        const queue = queueOf([a, b]);
        queue.setLooping(false);
        expect(queue.previous()).toBeNull();
        expect(queue.next()).toBe(b);
        expect(queue.next()).toBeNull();
        expect(queue.getCurrentTrack()).toBe(b);
    });

    it("returns null on an empty queue", () => {
        const queue = new PlaybackQueue();
        expect(queue.next()).toBeNull();
        expect(queue.previous()).toBeNull();
    });

    it("plays queued tracks first, then resumes after the main track", () => {
        const queue = queueOf([a, b, c]);
        queue.setLooping(false);
        queue.next();
        queue.next(); // at c, the end
        queue.enqueue(d);
        queue.enqueue(e);
        expect(ids([queue.next(), queue.next()])).toEqual(["d", "e"]);
        expect(queue.getCurrentIndex()).toBe(2);
        expect(queue.getPriorityCurrent()?.track).toBe(e);
        // The end of a non-looping queue.
        expect(queue.next()).toBeNull();
        expect(queue.isPlayingFromPriority()).toBe(false);
    });

    it("previous from a queued track goes back to the main track", () => {
        const queue = queueOf([a, b]);
        queue.enqueue(c);
        queue.next();
        expect(queue.getCurrentTrack()).toBe(c);
        expect(queue.previous()).toBe(a);
        expect(queue.getPriorityEntries()).toEqual([]);
    });
});

describe("the priority queue", () => {
    it("enqueues at the end, next, or a given index, with unique ids", () => {
        const queue = queueOf([a]);
        const first = queue.enqueue(b);
        const second = queue.enqueue(b);
        expect(first.entryId).not.toBe(second.entryId);
        queue.enqueueNext(c);
        queue.insertPriority(d, 1);
        queue.insertPriority(e, 99);
        queue.insertPriority(a, -4);
        expect(ids(queue.getPriorityEntries().map(entry => entry.track))).toEqual(["a", "c", "d", "b", "b", "e"]);
    });

    it("replaces the entries array on change", () => {
        const queue = queueOf([a]);
        const before = queue.getPriorityEntries();
        queue.enqueue(b);
        expect(queue.getPriorityEntries()).not.toBe(before);
    });

    it("removes entries by id", () => {
        const queue = queueOf([a]);
        const entry = queue.enqueue(b);
        expect(queue.removeFromPriority("missing")).toBe(false);
        expect(queue.removeFromPriority(entry.entryId)).toBe(true);
        expect(queue.getPriorityEntries()).toEqual([]);
    });

    it("plays one entry right away and keeps the ones before it", () => {
        const queue = queueOf([a]);
        queue.enqueue(b);
        const target = queue.enqueue(c);
        queue.enqueue(d);
        expect(queue.playFromPriority("missing")).toBeNull();
        expect(queue.playFromPriority(target.entryId)).toBe(c);
        expect(queue.getCurrentTrack()).toBe(c);
        expect(ids(queue.getPriorityEntries().map(entry => entry.track))).toEqual(["b", "d"]);
    });

    it("moves entries, clamping the target", () => {
        const queue = queueOf([a]);
        const [x, , z] = [queue.enqueue(b), queue.enqueue(c), queue.enqueue(d)];
        expect(queue.movePriority("missing", 0)).toBe(false);
        expect(queue.movePriority(x.entryId, 0)).toBe(false);
        expect(queue.movePriority(x.entryId, 50)).toBe(true);
        expect(queue.movePriority(z.entryId, -1)).toBe(true);
        expect(ids(queue.getPriorityEntries().map(entry => entry.track))).toEqual(["d", "c", "b"]);
    });
});

describe("shuffle", () => {
    it("ignores a repeated setting", () => {
        const queue = queueOf([a, b]);
        const v = queue.getVersion();
        queue.setShuffle(false);
        expect(queue.getVersion()).toBe(v);
        expect(queue.isShuffled()).toBe(false);
        expect(queue.getShuffleOrder()).toBeNull();
    });

    it("keeps the current track first and restores the original order when turned off", () => {
        const queue = queueOf([a, b, c, d], 2);
        queue.setShuffle(true, rotate);
        expect(queue.isShuffled()).toBe(true);
        expect(queue.getCurrentTrack()).toBe(c);
        expect(queue.getCurrentIndex()).toBe(0);
        // others [0, 1, 3] rotated by the seed.
        expect(queue.getShuffleOrder()).toEqual([2, 1, 3, 0]);
        expect(ids(queue.getTracks())).toEqual(["c", "b", "d", "a"]);

        queue.next(); // b
        queue.setShuffle(false);
        expect(ids(queue.getTracks())).toEqual(["a", "b", "c", "d"]);
        expect(queue.getCurrentTrack()).toBe(b);
        expect(queue.getCurrentIndex()).toBe(1);
        expect(queue.getShuffleOrder()).toBeNull();
    });

    it("stays on while empty so the next source is shuffled", () => {
        const queue = new PlaybackQueue();
        queue.setShuffle(true);
        expect(queue.getShuffleOrder()).toBeNull();
        queue.setShuffle(false);
        expect(queue.isShuffled()).toBe(false);
    });

    it("shuffles everything when nothing is selected", () => {
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 0, source, [], null);
        // Force "no current track" through an empty restore, then shuffle a list.
        queue.restore([], 0, null, [], null);
        queue.setShuffle(true, rotate);
        expect(queue.getTracks()).toEqual([]);
    });
});

describe("restore", () => {
    it("restores the main queue, priority entries and the playing entry", () => {
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 9, source, [d], e);
        expect(queue.getCurrentIndex()).toBe(2);
        expect(queue.getCurrentTrack()).toBe(e);
        expect(queue.getMainTrack()).toBe(c);
        expect(ids(queue.getPriorityEntries().map(entry => entry.track))).toEqual(["d"]);
        expect(queue.isShuffled()).toBe(false);
    });

    it("uses a saved shuffle order when it is a permutation", () => {
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 1, source, [], null, true, [2, 0, 1]);
        expect(ids(queue.getTracks())).toEqual(["c", "a", "b"]);
        expect(queue.getCurrentTrack()).toBe(a);
        expect(queue.getOriginalTracks()).toEqual([a, b, c]);
    });

    it.each([
        ["missing", null],
        ["wrong length", [0, 1]],
        ["out of range", [0, 1, 3]],
        ["duplicate", [0, 0, 1]],
        ["not an integer", [0, 1.5, 2]],
    ])("reshuffles around the current track when the saved order is %s", (_, order) => {
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 1, source, [], null, true, order as number[] | null);
        expect(queue.getCurrentTrack()).toBe(b);
        expect(queue.getCurrentIndex()).toBe(0);
        expect(new Set(queue.getShuffleOrder())).toEqual(new Set([0, 1, 2]));
    });

    it("handles an empty restore", () => {
        const queue = new PlaybackQueue();
        queue.restore([], 3, null, [], null, true);
        expect(queue.getCurrentIndex()).toBe(-1);
        expect(queue.getShuffleOrder()).toBeNull();
    });
});

describe("upcoming tracks", () => {
    it("lists the rest, then the wrapped start when looping", () => {
        const queue = queueOf([a, b, c, d], 2);
        expect(queue.getUpcomingIndices()).toEqual([3, 0, 1]);
        queue.setLooping(false);
        expect(queue.getUpcomingIndices()).toEqual([3]);
    });

    it("moves a track within the rest of the queue", () => {
        const queue = queueOf([a, b, c, d], 0);
        expect(queue.moveUpcoming(-1, 0)).toBe(false);
        expect(queue.moveUpcoming(9, 0)).toBe(false);
        expect(queue.moveUpcoming(0, 0)).toBe(false);
        expect(queue.moveUpcoming(2, -5)).toBe(true);
        expect(ids(queue.getTracks())).toEqual(["a", "d", "b", "c"]);
        expect(queue.getCurrentTrack()).toBe(a);
    });

    it("moves a wrapped track, making the current track first", () => {
        const queue = queueOf([a, b, c, d], 2);
        // upcoming: d, a, b → move b to the front.
        expect(queue.moveUpcoming(2, 0)).toBe(true);
        expect(ids(queue.getTracks())).toEqual(["c", "b", "d", "a"]);
        expect(queue.getCurrentIndex()).toBe(0);
        expect(queue.getCurrentTrack()).toBe(c);
    });

    it("moves the shuffle order along, leaving the original order alone", () => {
        const queue = queueOf([a, b, c, d], 0);
        queue.setShuffle(true, rotate); // [a, c, d, b], order [0, 2, 3, 1]
        expect(queue.moveUpcoming(2, 0)).toBe(true);
        expect(ids(queue.getTracks())).toEqual(["a", "b", "c", "d"]);
        expect(queue.getShuffleOrder()).toEqual([0, 1, 2, 3]);
        queue.setShuffle(false);
        expect(ids(queue.getTracks())).toEqual(["a", "b", "c", "d"]);
    });

    it("removes an upcoming track", () => {
        const queue = queueOf([a, b, c, d], 2);
        expect(queue.removeUpcoming(2)).toBe(false); // the current track
        expect(queue.removeUpcoming(0)).toBe(true); // wrapped, before current
        expect(ids(queue.getTracks())).toEqual(["b", "c", "d"]);
        expect(queue.getCurrentTrack()).toBe(c);
        expect(queue.getCurrentIndex()).toBe(1);
    });

    it("removes an upcoming track from the original order too while shuffled", () => {
        const queue = queueOf([a, b, c, d], 0);
        queue.setShuffle(true, rotate); // [a, c, d, b]
        expect(queue.removeUpcoming(1)).toBe(true); // c
        expect(ids(queue.getTracks())).toEqual(["a", "d", "b"]);
        queue.setShuffle(false);
        expect(ids(queue.getTracks())).toEqual(["a", "b", "d"]);
    });
});

describe("select", () => {
    it("selects a main track and leaves queued entries alone", () => {
        const queue = queueOf([a, b, c]);
        queue.enqueue(d);
        queue.next();
        expect(queue.select(-1)).toBeNull();
        expect(queue.select(3)).toBeNull();
        expect(queue.select(2)).toBe(c);
        expect(queue.isPlayingFromPriority()).toBe(false);
        expect(queue.getPriorityEntries()).toHaveLength(0);
    });
});

describe("replaceTrack", () => {
    it("swaps every copy and keeps entry ids", () => {
        const queue = queueOf([a, b, a], 0);
        queue.setShuffle(true, rotate);
        const entry = queue.enqueue(a);
        queue.enqueue(c);
        queue.playFromPriority(entry.entryId);
        const queuedA = queue.enqueue(a);
        const fresh = { ...a, uri: "/new.mp3" };
        expect(queue.replaceTrack("a", fresh)).toBe(true);
        expect(queue.getTracks().filter(t => t.id === "a").every(t => t === fresh)).toBe(true);
        expect(queue.getOriginalTracks().filter(t => t.id === "a").every(t => t === fresh)).toBe(true);
        expect(queue.getPriorityCurrent()).toEqual({ entryId: entry.entryId, track: fresh });
        expect(queue.getPriorityEntries().find(x => x.entryId === queuedA.entryId)?.track).toBe(fresh);
        expect(queue.getPriorityEntries().find(x => x.track.id === "c")?.track).toBe(c);
    });

    it("reports when nothing matched", () => {
        const queue = queueOf([a]);
        const v = queue.getVersion();
        expect(queue.replaceTrack("zzz", b)).toBe(false);
        expect(queue.getVersion()).toBe(v);
    });

    it("leaves a different playing entry alone", () => {
        const queue = queueOf([a]);
        queue.enqueue(b);
        queue.next();
        queue.replaceTrack("a", { ...a, title: "new" });
        expect(queue.getPriorityCurrent()?.track).toBe(b);
    });
});

describe("removeTrack", () => {
    it("does nothing for an unknown track", () => {
        expect(queueOf([a]).removeTrack("zzz")).toEqual({ removed: false, currentRemoved: false, next: null });
    });

    it("removes a track that isn't playing and keeps the position", () => {
        const queue = queueOf([a, b, c, b], 2);
        queue.enqueue(b);
        expect(queue.removeTrack("b")).toEqual({ removed: true, currentRemoved: false, next: null });
        expect(ids(queue.getTracks())).toEqual(["a", "c"]);
        expect(queue.getCurrentTrack()).toBe(c);
        expect(queue.getPriorityEntries()).toEqual([]);
    });

    it("moves on to the following track when the current one goes", () => {
        const queue = queueOf([a, b, c], 1);
        expect(queue.removeTrack("b")).toEqual({ removed: true, currentRemoved: true, next: c });
        expect(queue.getCurrentTrack()).toBe(c);
    });

    it("wraps to the start after removing the last track of a looping queue", () => {
        const queue = queueOf([a, b, c], 2);
        expect(queue.removeTrack("c").next).toBe(a);
    });

    it("stops after removing the last track of a non-looping queue", () => {
        const queue = queueOf([a, b], 1);
        queue.setLooping(false);
        expect(queue.removeTrack("b")).toEqual({ removed: true, currentRemoved: true, next: null });
    });

    it("lands on the next track when the first one goes", () => {
        const queue = queueOf([a, b], 0);
        queue.setLooping(false);
        expect(queue.removeTrack("a").next).toBe(b);
    });

    it("empties the queue when its only track goes", () => {
        const queue = queueOf([a, a], 0);
        queue.setShuffle(true, rotate);
        expect(queue.removeTrack("a")).toEqual({ removed: true, currentRemoved: true, next: null });
        expect(queue.getCurrentIndex()).toBe(-1);
        expect(queue.getShuffleOrder()).toBeNull();
    });

    it("drops a playing queued track and resumes the main queue", () => {
        const queue = queueOf([a, b], 0);
        queue.enqueue(c);
        queue.next();
        expect(queue.removeTrack("c")).toEqual({ removed: true, currentRemoved: true, next: b });
    });

    it("plays the next queued entry when the playing one goes", () => {
        const queue = queueOf([a, b], 0);
        queue.enqueue(c);
        queue.enqueue(d);
        queue.next();
        expect(queue.removeTrack("c").next).toBe(d);
    });

    it("keeps the shuffle order in step with the original order", () => {
        const queue = queueOf([a, b, c, d], 0);
        queue.setShuffle(true, rotate); // [a, c, d, b], order [0, 2, 3, 1]
        queue.next(); // c
        expect(queue.removeTrack("b").currentRemoved).toBe(false);
        expect(ids(queue.getTracks())).toEqual(["a", "c", "d"]);
        expect(queue.getShuffleOrder()).toEqual([0, 1, 2]);
        expect(queue.getCurrentTrack()).toBe(c);
        queue.setShuffle(false);
        expect(ids(queue.getTracks())).toEqual(["a", "c", "d"]);
        expect(queue.getCurrentTrack()).toBe(c);
    });

    it("removes a main track that's behind a playing queued track", () => {
        const queue = queueOf([a, b, c], 1);
        queue.enqueue(d);
        queue.next();
        expect(queue.removeTrack("a")).toEqual({ removed: true, currentRemoved: false, next: null });
        expect(queue.getCurrentIndex()).toBe(0);
        expect(queue.getMainTrack()).toBe(b);
        expect(queue.getCurrentTrack()).toBe(d);
    });
});
