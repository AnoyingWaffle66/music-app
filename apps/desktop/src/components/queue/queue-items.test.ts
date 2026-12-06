import { describe, expect, it, vi } from "vitest";
import { track } from "../../test/fixtures";
import { buildListItems, buildRows, getQueueMenuItems } from "./queue-items";
import type { QueueActions } from "./types";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const tracks = ["a", "b", "c", "d"].map(id => track({ id }));
const entry = (id: string) => ({ entryId: `q-${id}`, track: track({ id }) });
const ids = (rows: { track: { id: string } }[]) => rows.map(r => r.track.id);

describe("buildRows", () => {
    it("lists the current song and what comes after it", () => {
        const { current, priority, main } = buildRows(tracks, 1, [], null, false);
        expect(current).toEqual({ kind: "current", key: "main:1", track: tracks[1] });
        expect(priority).toEqual([]);
        expect(main.map(r => [r.track.id, r.key, (r as { position: number }).position, (r as { count: number }).count])).toEqual([
            ["c", "main:2", 0, 2],
            ["d", "main:3", 1, 2],
        ]);
    });

    it("wraps around when looping", () => {
        expect(ids(buildRows(tracks, 2, [], null, true).main)).toEqual(["d", "a", "b"]);
    });

    it("shows a playing queued song first, with the interrupted song coming round last", () => {
        const { current, priority, main } = buildRows(tracks, 1, [entry("x"), entry("y")], entry("p"), true);
        expect(current).toEqual({ kind: "current", key: "q-p", track: entry("p").track });
        expect(priority.map(r => [r.key, (r as { position: number }).position, (r as { count: number }).count])).toEqual([
            ["q-x", 0, 2],
            ["q-y", 1, 2],
        ]);
        expect(ids(main)).toEqual(["c", "d", "a", "b"]);
        expect(main.at(-1)).toMatchObject({ index: 1, position: null, count: 3 });
    });

    it("lists the whole source when nothing is playing", () => {
        const { current, main } = buildRows(tracks, -1, [], null, false);
        expect(current).toBeNull();
        expect(ids(main)).toEqual(["a", "b", "c", "d"]);
    });
});

describe("buildListItems", () => {
    it("adds section headers only when songs are queued", () => {
        expect(buildListItems(tracks, 2, [], null, false).map(i => i.key)).toEqual(["main:2", "main:3"]);
        const items = buildListItems(tracks, 2, [entry("x")], null, false);
        expect(items.map(i => i.key)).toEqual(["main:2", "section:priority", "q-x", "section:main", "main:3"]);
        expect(items.filter(i => i.type === "row").map(i => (i as { number: number }).number)).toEqual([1, 2, 3]);
        expect(buildListItems(tracks, 3, [entry("x")], null, false).map(i => i.key)).toEqual(["main:3", "section:priority", "q-x"]);
    });
});

describe("getQueueMenuItems", () => {
    const actions = (): QueueActions => ({
        playMain: vi.fn(),
        playPriority: vi.fn(),
        togglePlayback: vi.fn(),
        addToQueue: vi.fn(),
        removeFromQueue: vi.fn(),
        clearQueued: vi.fn(),
        moveQueued: vi.fn(),
        moveUpcoming: vi.fn(),
        queueUpcoming: vi.fn(),
        removeUpcoming: vi.fn(),
    });
    const select = (items: { label: string; onSelect: () => void }[], label: string, nth = 0) => items.filter(i => i.label === label)[nth].onSelect();

    it("offers only the song actions for the current song", () => {
        const labels = getQueueMenuItems({ kind: "current", key: "k", track: tracks[0] }, actions()).map(i => i.label);
        expect(labels).not.toContain("Move up");
        expect(labels).toContain("Add to playlist");
    });

    it("reorders and removes queued songs", () => {
        const a = actions();
        const items = getQueueMenuItems({ kind: "priority", key: "q", track: tracks[0], entryId: "q", position: 0, count: 2 }, a);
        expect(items.find(i => i.label === "Move up")?.disabled).toBe(true);
        expect(items.find(i => i.label === "Move down")?.disabled).toBe(false);
        select(items, "Move up");
        select(items, "Move down");
        select(items, "Remove from queue");
        expect(a.moveQueued).toHaveBeenCalledWith("q", -1);
        expect(a.moveQueued).toHaveBeenCalledWith("q", 1);
        expect(a.removeFromQueue).toHaveBeenCalledWith("q");
    });

    it("plays next, reorders and removes upcoming songs", () => {
        const a = actions();
        const items = getQueueMenuItems({ kind: "main", key: "m", track: tracks[3], index: 3, position: 1, count: 2 }, a);
        expect(items.find(i => i.label === "Move down")?.disabled).toBe(true);
        select(items, "Play next");
        select(items, "Move up");
        select(items, "Move down");
        select(items, "Remove from queue");
        expect(a.queueUpcoming).toHaveBeenCalledWith(3, 0);
        expect(a.moveUpcoming).toHaveBeenCalledWith(1, 0);
        expect(a.moveUpcoming).toHaveBeenCalledWith(1, 2);
        expect(a.removeUpcoming).toHaveBeenCalledWith(3);
        expect(getQueueMenuItems({ kind: "main", key: "m", track: tracks[1], index: 1, position: null, count: 2 }, a).map(i => i.label)).not.toContain("Play next");
    });
});
