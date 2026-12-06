import { describe, expect, it } from "vitest";
import { shuffle } from "./index";

/** A generator that returns the given values in turn. */
function sequence(...values: number[]) {
    let i = 0;
    return () => values[i++ % values.length];
}

describe("shuffle", () => {
    it("returns a copy and leaves the input untouched", () => {
        const input = [1, 2, 3, 4];
        const result = shuffle(input, sequence(0.5));
        expect(input).toEqual([1, 2, 3, 4]);
        expect(result).not.toBe(input);
        expect([...result].sort()).toEqual([1, 2, 3, 4]);
    });

    it("handles empty and single-item lists", () => {
        expect(shuffle([])).toEqual([]);
        expect(shuffle(["a"])).toEqual(["a"]);
    });

    it("is a Fisher-Yates shuffle driven by the random source", () => {
        // random() = 0 always picks j = 0: each step swaps i with the first.
        expect(shuffle([1, 2, 3], () => 0)).toEqual([2, 3, 1]);
        // random() just under 1 picks j = i: nothing moves.
        expect(shuffle([1, 2, 3], () => 0.999)).toEqual([1, 2, 3]);
    });

    it("can produce every permutation of three items", () => {
        const seen = new Set<string>();
        for (const a of [0, 0.4, 0.8]) for (const b of [0, 0.6]) seen.add(shuffle([1, 2, 3], sequence(a, b)).join());
        expect(seen.size).toBe(6);
    });
});
