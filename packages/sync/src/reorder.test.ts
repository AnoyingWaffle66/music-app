import { describe, expect, it } from "vitest";
import { likedAtForOrder, moveEntry, visibleToFullIndex } from "./reorder";

const entries = ["a", "b", "c", "d"].map(entryId => ({ entryId }));
const order = (list: { entryId: string }[]) => list.map(e => e.entryId).join("");

describe("moveEntry", () => {
    it("moves an entry, clamping the index", () => {
        expect(order(moveEntry(entries, "a", 2))).toBe("bcad");
        expect(order(moveEntry(entries, "d", -9))).toBe("dabc");
        expect(order(moveEntry(entries, "a", 99))).toBe("bcda");
    });

    it("returns the same array when nothing moves", () => {
        expect(moveEntry(entries, "b", 1)).toBe(entries);
    });

    it("throws for an unknown entry", () => {
        expect(() => moveEntry(entries, "z", 0)).toThrow("Playlist entry not found: z");
    });
});

describe("visibleToFullIndex", () => {
    it("is the same index when everything is visible", () => {
        const ids = ["a", "b", "c", "d"];
        for (let to = 0; to < 4; to++) {
            const full = visibleToFullIndex(entries, ids, "a", to);
            expect(order(moveEntry(entries, "a", full))).toBe(order(moveEntry(entries, "a", to)));
        }
    });

    it("keeps hidden entries next to their visible neighbours", () => {
        // b is hidden: visible a, c, d.
        const visible = ["a", "c", "d"];
        expect(order(moveEntry(entries, "d", visibleToFullIndex(entries, visible, "d", 0)))).toBe("dabc");
        expect(order(moveEntry(entries, "a", visibleToFullIndex(entries, visible, "a", 2)))).toBe("bcda");
        expect(order(moveEntry(entries, "a", visibleToFullIndex(entries, visible, "a", 1)))).toBe("bcad");
        expect(order(moveEntry(entries, "d", visibleToFullIndex(entries, visible, "d", -5)))).toBe("dabc");
        expect(order(moveEntry(entries, "a", visibleToFullIndex(entries, visible, "a", 50)))).toBe("bcda");
    });

    it("leaves the entry where it is when it's the only visible one", () => {
        expect(visibleToFullIndex(entries, ["c"], "c", 0)).toBe(2);
    });
});

describe("likedAtForOrder", () => {
    const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
    // Shown newest first: a (40), b (30), c (20), d (10).
    const likes = [
        { trackId: "c", likedAt: t(20) },
        { trackId: "a", likedAt: t(40) },
        { trackId: "d", likedAt: t(10) },
        { trackId: "b", likedAt: t(30) },
    ];

    it("changes nothing when the order is unchanged", () => {
        expect(likedAtForOrder(likes, ["a", "b", "c", "d"])).toEqual([]);
    });

    it("ignores unknown ids and an empty order", () => {
        expect(likedAtForOrder(likes, [])).toEqual([]);
        expect(likedAtForOrder(likes, ["zz"])).toEqual([]);
    });

    it("gives one moved song a time between its new neighbours", () => {
        expect(likedAtForOrder(likes, ["a", "c", "b", "d"])).toEqual([{ trackId: "c", likedAt: t(35) }]);
    });

    it("puts a song moved to the top a second above the newest", () => {
        expect(likedAtForOrder(likes, ["d", "a", "b", "c"])).toEqual([{ trackId: "d", likedAt: t(41) }]);
    });

    it("puts a song moved to the bottom a second below the oldest", () => {
        expect(likedAtForOrder(likes, ["b", "c", "d", "a"])).toEqual([{ trackId: "a", likedAt: t(9) }]);
    });

    it("spreads a run of moved songs evenly", () => {
        const changes = likedAtForOrder(likes, ["a", "d", "c", "b"]);
        // The longest kept run is a + one of the others; whatever moved must
        // now sort in the requested order.
        const time = new Map(likes.map(like => [like.trackId, like.likedAt]));
        for (const change of changes) time.set(change.trackId, change.likedAt);
        const sorted = [...time.entries()].sort((x, y) => y[1].localeCompare(x[1])).map(([id]) => id);
        expect(sorted).toEqual(["a", "d", "c", "b"]);
        expect(changes).toHaveLength(2);
    });

    it("produces the requested order for any permutation", () => {
        const ids = ["a", "b", "c", "d"];
        const permutations = (list: string[]): string[][] =>
            list.length <= 1 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map(p => [x, ...p]));
        for (const wanted of permutations(ids)) {
            const time = new Map(likes.map(like => [like.trackId, like.likedAt]));
            for (const change of likedAtForOrder(likes, wanted)) time.set(change.trackId, change.likedAt);
            const sorted = [...time.entries()].sort((x, y) => y[1].localeCompare(x[1])).map(([id]) => id);
            expect(sorted).toEqual(wanted);
        }
    });
});
