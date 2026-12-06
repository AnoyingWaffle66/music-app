import { describe, expect, it } from "vitest";
import { fft, hannWindow } from "./fft";

describe("fft", () => {
    it("finds a pure tone in its bin", () => {
        const n = 64;
        const re = new Float32Array(n);
        const im = new Float32Array(n);
        for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 5 * i) / n);
        fft(re, im);
        const magnitude = (k: number) => Math.hypot(re[k], im[k]);
        expect(magnitude(5)).toBeCloseTo(n / 2, 3);
        expect(magnitude(n - 5)).toBeCloseTo(n / 2, 3);
        expect(magnitude(4)).toBeCloseTo(0, 3);
    });

    it("turns a constant into DC only", () => {
        const re = new Float32Array([1, 1, 1, 1]);
        const im = new Float32Array(4);
        fft(re, im);
        expect([...re]).toEqual([4, 0, 0, 0]);
    });
});

describe("hannWindow", () => {
    it("is zero at the ends, one in the middle, and cached", () => {
        const w = hannWindow(5);
        expect(w[0]).toBeCloseTo(0);
        expect(w[2]).toBeCloseTo(1);
        expect(w[4]).toBeCloseTo(0);
        expect(hannWindow(5)).toBe(w);
    });
});
