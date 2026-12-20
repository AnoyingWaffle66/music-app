import type { PlaybackSource, ReportedQueue, ShuffleRecipe, Track } from "@music/shared-types";
import { describe, expect, it } from "vitest";
import {
    dropFromRecipe,
    isShuffleRecipe,
    PlaybackQueue,
    rebuildReportedQueue,
    replayShuffle,
    reportQueue,
    shuffledOrder,
    type RebuiltQueue,
} from "./index";

function track(id: string): Track {
    return { id, title: id.toUpperCase(), sourceId: "local", uri: `/m/${id}.mp3` };
}

const all = ["a", "b", "c", "d", "e", "f", "g", "h"].map(track);
const [a, b, c, d, e, f] = all;
const source: PlaybackSource = { kind: "playlist", id: "p", name: "Mix" };
const ids = (tracks: Track[]) => tracks.map(t => t.id);
const library = (tracks: Track[] = all) => new Map(tracks.map(t => [t.id, t]));

function shuffledQueue(tracks: Track[], start: number, seed: number) {
    const queue = new PlaybackQueue();
    queue.setMain(tracks, start, source);
    queue.setShuffle(true, seed);
    return queue;
}

/** The recipe recreates exactly the queue's shuffle: its original tracks and order. */
function expectRecipeMatches(queue: PlaybackQueue) {
    const recipe = queue.getShuffleRecipe();
    expect(recipe).not.toBeNull();
    const replayed = replayShuffle(recipe!);
    expect(replayed.originalIds).toEqual(ids(queue.getOriginalTracks()));
    expect(replayed.shuffleOrder).toEqual(queue.getShuffleOrder());
    expect(replayed.shuffleOrder.map(i => replayed.originalIds[i])).toEqual(ids(queue.getTracks()));
}

/** Restores a rebuilt queue on a fresh "device". */
function restored(rebuilt: RebuiltQueue) {
    const queue = new PlaybackQueue();
    queue.restore(rebuilt.tracks, rebuilt.mainIndex, rebuilt.source, rebuilt.priority, rebuilt.current, rebuilt.shuffleEnabled, rebuilt.shuffleOrder, rebuilt.recipe);
    return queue;
}

describe("shuffledOrder", () => {
    it("puts the anchor first and every other index once after it", () => {
        const order = shuffledOrder(8, 3, 12345);
        expect(order[0]).toBe(3);
        expect([...order].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it("is the same for the same seed and differs between seeds", () => {
        expect(shuffledOrder(8, 0, 99)).toEqual(shuffledOrder(8, 0, 99));
        const orders = new Set([1, 2, 3, 4, 5].map(seed => shuffledOrder(8, 0, seed).join()));
        expect(orders.size).toBeGreaterThan(1);
    });

    it("shuffles every index when there's no anchor (or it's out of range)", () => {
        for (const anchor of [-1, 8]) {
            const order = shuffledOrder(8, anchor, 5);
            expect([...order].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        }
        expect(shuffledOrder(0, -1, 5)).toEqual([]);
    });
});

describe("the shuffle recipe", () => {
    it("is written when shuffle turns on and recreates the order", () => {
        const queue = shuffledQueue(all, 2, 77);
        expect(queue.getShuffleRecipe()).toEqual({ baseIds: ids(all), anchor: 2, seed: 77, edits: [] });
        expect(queue.getCurrentTrack()).toBe(c);
        expectRecipeMatches(queue);
    });

    it("is null while not shuffled, and cleared when shuffle turns off", () => {
        const queue = new PlaybackQueue();
        queue.setMain(all, 0, source);
        expect(queue.getShuffleRecipe()).toBeNull();
        queue.setShuffle(true, 1);
        queue.setShuffle(false);
        expect(queue.getShuffleRecipe()).toBeNull();
    });

    it("starts again for each new source while shuffle stays on", () => {
        const queue = shuffledQueue(all, 0, 1);
        queue.moveUpcoming(0, 3);
        queue.setMain([a, b, c, d], 1, source);
        const recipe = queue.getShuffleRecipe()!;
        expect(recipe.baseIds).toEqual(["a", "b", "c", "d"]);
        expect(recipe.anchor).toBe(1);
        expect(recipe.edits).toEqual([]);
        expectRecipeMatches(queue);
    });

    it("follows moves, within the rest of the queue and wrapping round", () => {
        const queue = shuffledQueue(all, 0, 3);
        queue.next();
        queue.next();
        expect(queue.moveUpcoming(0, 2)).toBe(true);
        expectRecipeMatches(queue);
        // A track from before the current one (the queue loops) moved forward.
        const upcoming = queue.getUpcomingIndices().length;
        expect(queue.moveUpcoming(upcoming - 1, 0)).toBe(true);
        expectRecipeMatches(queue);
        expect(queue.getShuffleRecipe()!.edits.map(edit => edit.kind)).toEqual(["move", "move"]);
    });

    it("follows removing upcoming tracks, before and after the current one", () => {
        const queue = shuffledQueue(all, 0, 11);
        queue.next();
        queue.next();
        expect(queue.removeUpcoming(5)).toBe(true);
        expectRecipeMatches(queue);
        expect(queue.removeUpcoming(0)).toBe(true);
        expectRecipeMatches(queue);
        expect(queue.getShuffleRecipe()!.edits).toEqual([
            { kind: "remove", current: 2, index: 5 },
            { kind: "remove", current: 2, index: 0 },
        ]);
    });

    it("follows removing every copy of a track", () => {
        const queue = shuffledQueue([a, b, c, b, d, e], 0, 21);
        queue.removeTrack("b");
        expect(ids(queue.getOriginalTracks())).toEqual(["a", "c", "d", "e"]);
        expect(queue.getShuffleRecipe()!.edits).toEqual([{ kind: "removeTrack", id: "b" }]);
        expectRecipeMatches(queue);
    });

    it("follows a mix of edits", () => {
        const queue = shuffledQueue(all, 4, 2024);
        queue.moveUpcoming(1, 4);
        queue.next();
        queue.removeUpcoming(queue.getUpcomingIndices()[2]);
        queue.removeTrack("a");
        queue.moveUpcoming(3, 0);
        queue.removeTrack(queue.getTracks()[queue.getCurrentIndex()].id);
        expectRecipeMatches(queue);
    });

    it("swaps a replaced track's id, in edits too", () => {
        const queue = shuffledQueue([a, b, c, d], 0, 8);
        queue.removeTrack("c");
        const newB = track("b2");
        expect(queue.replaceTrack("b", newB)).toBe(true);
        expect(queue.getShuffleRecipe()!.baseIds).toEqual(["a", "b2", "c", "d"]);
        expectRecipeMatches(queue);
        // The removed track's id changes in its edit, so replaying still drops it.
        expect(queue.replaceTrack("c", track("c2"))).toBe(false);
        expect(queue.getShuffleRecipe()!.edits).toEqual([{ kind: "removeTrack", id: "c" }]);
    });

    it("renames a removed track in its edit when that id is swapped", () => {
        // A queue holding the track elsewhere (queued) while it was removed from the main one.
        const queue = shuffledQueue([a, b, c], 0, 8);
        queue.removeTrack("c");
        queue.restore(queue.getOriginalTracks(), 0, source, [], null, true, queue.getShuffleOrder(), {
            ...queue.getShuffleRecipe()!,
        });
        queue.enqueue(c);
        // Swapping "c", which is only queued, updates the recipe's removeTrack edit.
        expect(queue.replaceTrack("c", track("c2"))).toBe(true);
        expect(queue.getShuffleRecipe()!.edits).toEqual([{ kind: "removeTrack", id: "c2" }]);
        expect(queue.getShuffleRecipe()!.baseIds).toEqual(["a", "b", "c2"]);
    });

    it("is dropped when the last track goes", () => {
        const queue = shuffledQueue([a], 0, 1);
        queue.removeTrack("a");
        expect(queue.getShuffleRecipe()).toBeNull();
    });
});

describe("restoring with a recipe", () => {
    it("uses the recipe's order (over a saved one) and keeps it", () => {
        const original = shuffledQueue(all, 1, 55);
        original.moveUpcoming(0, 5);
        const recipe = original.getShuffleRecipe()!;
        const queue = new PlaybackQueue();
        queue.restore(original.getOriginalTracks(), 3, source, [], null, true, [0, 1, 2, 3, 4, 5, 6, 7], recipe);
        expect(ids(queue.getTracks())).toEqual(ids(original.getTracks()));
        expect(queue.getShuffleRecipe()).toBe(recipe);
        expect(queue.getCurrentIndex()).toBe(3);
    });

    it("falls back to the saved order when the recipe is for other tracks", () => {
        const recipe: ShuffleRecipe = { baseIds: ["x", "y", "z"], anchor: 0, seed: 1, edits: [] };
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 0, source, [], null, true, [2, 0, 1], recipe);
        expect(ids(queue.getTracks())).toEqual(["c", "a", "b"]);
        expect(queue.getShuffleRecipe()).toBeNull();
    });

    it("falls back when the recipe has the right ids in another order or count", () => {
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 0, source, [], null, true, [1, 2, 0], { baseIds: ["a", "c", "b"], anchor: 0, seed: 1, edits: [] });
        expect(ids(queue.getTracks())).toEqual(["b", "c", "a"]);
        expect(queue.getShuffleRecipe()).toBeNull();
        queue.restore([a, b, c], 0, source, [], null, true, [1, 2, 0], { baseIds: ["a", "b"], anchor: 0, seed: 1, edits: [] });
        expect(queue.getShuffleRecipe()).toBeNull();
    });

    it("ignores the recipe while shuffle is off", () => {
        const queue = new PlaybackQueue();
        queue.restore([a, b, c], 0, source, [], null, false, null, { baseIds: ["a", "b", "c"], anchor: 0, seed: 1, edits: [] });
        expect(ids(queue.getTracks())).toEqual(["a", "b", "c"]);
        expect(queue.getShuffleRecipe()).toBeNull();
    });
});

describe("reportQueue", () => {
    it("reports the playing order, position, shuffle and queued songs", () => {
        const queue = shuffledQueue(all, 2, 9);
        queue.next();
        queue.enqueue(f);
        expect(reportQueue(queue)).toEqual({
            source,
            trackIds: ids(queue.getTracks()),
            index: 1,
            shuffled: true,
            shuffle: queue.getShuffleRecipe(),
            priorityIds: ["f"],
            fromPriority: false,
        });
    });

    it("says when a queued song is playing", () => {
        const queue = new PlaybackQueue();
        queue.setMain([a, b], 0, source);
        queue.enqueue(c);
        queue.next();
        expect(reportQueue(queue)).toMatchObject({ trackIds: ["a", "b"], index: 0, fromPriority: true, priorityIds: [], shuffled: false, shuffle: null });
    });
});

describe("rebuildReportedQueue", () => {
    function report(queue: PlaybackQueue) {
        return reportQueue(queue);
    }

    it("rebuilds an unshuffled queue with every song", () => {
        const there = new PlaybackQueue();
        there.setMain([a, b, c, d], 2, source);
        there.enqueue(e);
        const rebuilt = rebuildReportedQueue(report(there), "c", library(), false)!;
        expect(rebuilt).toEqual({
            tracks: [a, b, c, d],
            mainIndex: 2,
            source,
            priority: [e],
            current: null,
            shuffleEnabled: false,
            shuffleOrder: null,
            recipe: null,
        });
    });

    it("leaves out songs this library doesn't have, staying on the same song", () => {
        const there = new PlaybackQueue();
        there.setMain([a, b, c, d, e], 3, source);
        there.enqueue(f);
        const rebuilt = rebuildReportedQueue(report(there), "d", library([a, c, d, e]), false)!;
        expect(ids(rebuilt.tracks)).toEqual(["a", "c", "d", "e"]);
        expect(rebuilt.mainIndex).toBe(2);
        expect(rebuilt.priority).toEqual([]);
    });

    it("recreates a shuffled queue exactly, so turning shuffle off works there too", () => {
        const there = shuffledQueue(all, 3, 4242);
        there.moveUpcoming(2, 5);
        there.next();
        there.removeUpcoming(there.getUpcomingIndices()[1]);
        const playing = there.getCurrentTrack()!.id;
        const rebuilt = rebuildReportedQueue(report(there), playing, library(), false)!;
        expect(rebuilt.shuffleEnabled).toBe(true);
        expect(rebuilt.recipe).toEqual(there.getShuffleRecipe());
        const here = restored(rebuilt);
        expect(ids(here.getTracks())).toEqual(ids(there.getTracks()));
        expect(here.getCurrentTrack()?.id).toBe(playing);
        here.setShuffle(false);
        there.setShuffle(false);
        expect(ids(here.getTracks())).toEqual(ids(there.getTracks()));
        expect(here.getCurrentTrack()?.id).toBe(there.getCurrentTrack()?.id);
    });

    it("drops missing songs from a shuffled queue the way removing them there would", () => {
        const there = shuffledQueue(all, 0, 31337);
        there.next();
        there.next();
        const playing = there.getCurrentTrack()!.id;
        const missing = all.map(t => t.id).filter(id => id !== playing).slice(0, 3);
        const have = all.filter(t => !missing.includes(t.id));
        const rebuilt = rebuildReportedQueue(report(there), playing, library(have), false)!;
        const here = restored(rebuilt);
        expect(ids(here.getTracks())).toEqual(ids(there.getTracks()).filter(id => !missing.includes(id)));
        expect(here.getCurrentTrack()?.id).toBe(playing);
        // One removal per missing song, in the queue's original order.
        const inOriginalOrder = ids(there.getOriginalTracks()).filter(id => missing.includes(id));
        expect(rebuilt.recipe!.edits).toEqual(inOriginalOrder.map(id => ({ kind: "removeTrack", id })));
        // Its recipe still recreates the order here.
        expectRecipeMatches(here);
    });

    it("keeps the order as it is when the recipe doesn't recreate it", () => {
        const there = shuffledQueue([a, b, c, d], 0, 5);
        const reported: ReportedQueue = { ...report(there), shuffle: { baseIds: ["a", "b", "c", "d"], anchor: 0, seed: 6, edits: [{ kind: "removeTrack", id: "d" }] } };
        const rebuilt = rebuildReportedQueue(reported, "a", library(), false)!;
        expect(ids(rebuilt.tracks)).toEqual(ids(there.getTracks()));
        expect(rebuilt.shuffleOrder).toEqual([0, 1, 2, 3]);
        expect(rebuilt.recipe).toBeNull();
    });

    it("keeps a shuffled order without a recipe as it is", () => {
        const reported: ReportedQueue = { source, trackIds: ["c", "a", "b"], index: 1, shuffled: true, shuffle: null };
        const rebuilt = rebuildReportedQueue(reported, "a", library(), false)!;
        expect(ids(rebuilt.tracks)).toEqual(["c", "a", "b"]);
        expect(rebuilt.shuffleOrder).toEqual([0, 1, 2]);
        const here = restored(rebuilt);
        here.setShuffle(false);
        expect(ids(here.getTracks())).toEqual(["c", "a", "b"]);
        expect(here.getCurrentTrack()).toBe(a);
    });

    it("uses this device's shuffle setting when an older app doesn't say", () => {
        const reported: ReportedQueue = { source, trackIds: ["a", "b", "c"], index: 0 };
        expect(rebuildReportedQueue(reported, "a", library(), true)).toMatchObject({ shuffleEnabled: true, shuffleOrder: [0, 1, 2], recipe: null, priority: [] });
        expect(rebuildReportedQueue(reported, "a", library(), false)).toMatchObject({ shuffleEnabled: false, shuffleOrder: null });
    });

    it("rebuilds a queued song playing, with the main queue to go back to", () => {
        const there = new PlaybackQueue();
        there.setMain([a, b, c], 1, source);
        there.enqueue(e);
        there.enqueue(f);
        there.next();
        const rebuilt = rebuildReportedQueue(report(there), "e", library(), false)!;
        expect(rebuilt).toMatchObject({ tracks: [a, b, c], mainIndex: 1, current: e, priority: [f] });
        const here = restored(rebuilt);
        expect(here.getCurrentTrack()).toBe(e);
        expect(here.next()).toBe(f);
        expect(here.next()).toBe(c);
    });

    it("treats a song an older app plays outside its main queue as a queued one", () => {
        const reported: ReportedQueue = { source, trackIds: ["a", "b"], index: 0 };
        expect(rebuildReportedQueue(reported, "e", library(), false)).toMatchObject({ current: e, tracks: [a, b], mainIndex: 0 });
    });

    it("gives up when the queued song playing isn't in this library", () => {
        const reported: ReportedQueue = { source, trackIds: ["a"], index: 0, fromPriority: true };
        expect(rebuildReportedQueue(reported, "zzz", library(), false)).toBeNull();
    });

    it("plays just the song when its main queue position isn't in this library's copy", () => {
        // The song's own entry is missing here (the library has it under another queue position).
        const reported: ReportedQueue = { source, trackIds: ["a", "x", "b"], index: 1, fromPriority: false, priorityIds: ["c"] };
        const byId = library([a, b, c]);
        byId.set("x2", track("x2"));
        expect(rebuildReportedQueue(reported, "x2", byId, false)).toEqual({
            tracks: [track("x2")],
            mainIndex: 0,
            source,
            priority: [c],
            current: null,
            shuffleEnabled: false,
            shuffleOrder: null,
            recipe: null,
        });
        expect(rebuildReportedQueue({ ...reported, shuffled: true }, "x2", byId, false)).toMatchObject({ shuffleEnabled: true, shuffleOrder: [0] });
    });

    it("gives up when the song playing isn't in this library at all", () => {
        const reported: ReportedQueue = { source, trackIds: ["a", "x"], index: 1, fromPriority: false };
        expect(rebuildReportedQueue(reported, "x", library(), false)).toBeNull();
    });

    it("has no source when none of the main queue is here", () => {
        const reported: ReportedQueue = { source, trackIds: ["x", "y"], index: 0, fromPriority: true };
        expect(rebuildReportedQueue(reported, "a", library(), false)).toEqual({
            tracks: [],
            mainIndex: 0,
            source: null,
            priority: [],
            current: a,
            shuffleEnabled: false,
            shuffleOrder: null,
            recipe: null,
        });
    });
});

describe("isShuffleRecipe", () => {
    const valid: ShuffleRecipe = {
        baseIds: ["a", "b"],
        anchor: -1,
        seed: 3,
        edits: [
            { kind: "move", current: 0, from: 1, to: 0 },
            { kind: "remove", current: 0, index: 1 },
            { kind: "removeTrack", id: "a" },
        ],
    };

    it("accepts a recipe", () => {
        expect(isShuffleRecipe(valid)).toBe(true);
        expect(isShuffleRecipe({ ...valid, edits: [] })).toBe(true);
    });

    it.each([
        ["null", null],
        ["a string", "recipe"],
        ["no ids", { ...valid, baseIds: undefined }],
        ["a non-string id", { ...valid, baseIds: ["a", 1] }],
        ["a fractional anchor", { ...valid, anchor: 0.5 }],
        ["a missing seed", { ...valid, seed: undefined }],
        ["no edits", { ...valid, edits: null }],
        ["a null edit", { ...valid, edits: [null] }],
        ["a move without a target", { ...valid, edits: [{ kind: "move", current: 0, from: 1 }] }],
        ["a remove without an index", { ...valid, edits: [{ kind: "remove", current: 0 }] }],
        ["a removeTrack without an id", { ...valid, edits: [{ kind: "removeTrack", id: 3 }] }],
        ["an unknown edit", { ...valid, edits: [{ kind: "flip" }] }],
    ])("rejects %s", (_, value) => {
        expect(isShuffleRecipe(value)).toBe(false);
    });
});

describe("dropFromRecipe", () => {
    const recipe: ShuffleRecipe = { baseIds: ["a", "b", "c", "b", "d"], anchor: 0, seed: 17, edits: [] };

    it("returns the same recipe when nothing is missing", () => {
        expect(dropFromRecipe(recipe, () => false)).toBe(recipe);
    });

    it("removes each missing track once, every copy of it", () => {
        const dropped = dropFromRecipe(recipe, id => id === "b" || id === "d");
        expect(dropped.edits).toEqual([
            { kind: "removeTrack", id: "b" },
            { kind: "removeTrack", id: "d" },
        ]);
        expect(replayShuffle(dropped).originalIds).toEqual(["a", "c"]);
        expect(recipe.edits).toEqual([]);
    });

    it("only looks at tracks still in the queue after its edits", () => {
        const edited: ShuffleRecipe = { ...recipe, edits: [{ kind: "removeTrack", id: "c" }] };
        expect(dropFromRecipe(edited, id => id === "c")).toBe(edited);
    });
});
