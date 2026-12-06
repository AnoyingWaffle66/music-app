import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeBands, RENDERERS, withAlpha, type DrawInput } from "./renderers";

/** A canvas context that records what's drawn. */
function recordingContext() {
    const calls: [string, unknown[]][] = [];
    const record = (name: string) => (...args: unknown[]) => void calls.push([name, args]);
    const gradient = { addColorStop: vi.fn() };
    const ctx = {
        calls,
        gradient,
        createLinearGradient: vi.fn(() => gradient),
        beginPath: record("beginPath"),
        roundRect: record("roundRect"),
        fill: record("fill"),
        stroke: record("stroke"),
        arc: record("arc"),
        moveTo: record("moveTo"),
        lineTo: record("lineTo"),
        fillStyle: "" as unknown,
        strokeStyle: "" as unknown,
        lineWidth: 0,
        lineCap: "",
        lineJoin: "",
    };
    return ctx;
}

class FakePath {
    static last: FakePath;
    ops: string[] = [];
    constructor() {
        FakePath.last = this;
    }
    moveTo(x: number, y: number) {
        this.ops.push(`M${x},${y}`);
    }
    lineTo(x: number, y: number) {
        this.ops.push(`L${x},${y}`);
    }
    quadraticCurveTo() {
        this.ops.push("Q");
    }
}

beforeEach(() => vi.stubGlobal("Path2D", FakePath));
afterEach(() => vi.unstubAllGlobals());

function input(fields: Partial<DrawInput> = {}) {
    const ctx = recordingContext();
    return { ctx, draw: { ctx: ctx as unknown as CanvasRenderingContext2D, width: 100, height: 50, bands: new Float32Array([0, 0.5, 1, 0.25]), wave: new Float32Array([0, 1, -1, 3]), gain: 1, color: "#ff8000", ...fields } };
}

describe("computeBands", () => {
    it("averages wide bands and interpolates narrow ones", () => {
        const spectrum = new Float32Array(1024).map((_, i) => i / 1024);
        const out = new Float32Array(8);
        computeBands(spectrum, 44100, out);
        // Rising spectrum → rising bands, all in range.
        for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThan(out[i - 1]);
        expect(out.every(v => v >= 0 && v < 1)).toBe(true);
    });

    it("caps the top band at half the sample rate", () => {
        const out = new Float32Array(4);
        computeBands(new Float32Array(64).fill(0.5), 8000, out);
        expect([...out].every(v => Math.abs(v - 0.5) < 1e-6)).toBe(true);
    });
});

describe("withAlpha", () => {
    it("adds transparency to hex and rgb colors", () => {
        expect(withAlpha("#ff8000", 0.5)).toBe("rgba(255, 128, 0, 0.5)");
        expect(withAlpha("rgb(1, 2, 3)", 0.2)).toBe("rgba(1, 2, 3, 0.2)");
        expect(withAlpha("red", 0.2)).toBe("red");
    });
});

describe("RENDERERS", () => {
    it("draws a bar per band, at least 2px tall", () => {
        const { ctx, draw } = input();
        RENDERERS.bars(draw);
        const rects = ctx.calls.filter(([n]) => n === "roundRect").map(([, a]) => a);
        expect(rects).toHaveLength(4);
        expect(rects[0][3]).toBe(2);
        expect(rects[2][3]).toBe(50);
        expect(ctx.gradient.addColorStop).toHaveBeenCalledWith(1, "rgba(255, 128, 0, 0.35)");
    });

    it("draws mirrored bars around the middle", () => {
        const { ctx, draw } = input();
        RENDERERS.mirrored(draw);
        const rects = ctx.calls.filter(([n]) => n === "roundRect").map(([, a]) => a);
        expect(rects[2][1]).toBe(0);
        expect(rects[2][3]).toBe(50);
        expect(rects[0][3]).toBe(2);
    });

    it("draws the waveform as a curve with a glow, clamping loud points", () => {
        const { ctx, draw } = input();
        RENDERERS.wave(draw);
        expect(ctx.calls.filter(([n]) => n === "stroke")).toHaveLength(4);
        expect(ctx.strokeStyle).toBe("#ff8000");
        expect(FakePath.last.ops[0]).toBe("M0,25");
        expect(FakePath.last.ops.filter(op => op === "Q")).toHaveLength(3);
        expect(FakePath.last.ops.at(-1)).toBe(`L100,${25 - 25 * 0.9}`);
    });

    it("draws a flat line with too few points", () => {
        const { draw } = input({ wave: new Float32Array(1) });
        RENDERERS.wave(draw);
        expect(FakePath.last.ops).toEqual(["M0,25", "L100,25"]);
    });

    it("draws a ring of spokes, mirrored on both sides", () => {
        const { ctx, draw } = input();
        RENDERERS.radial(draw);
        expect(ctx.calls.filter(([n]) => n === "arc")).toHaveLength(1);
        expect(ctx.calls.filter(([n]) => n === "lineTo")).toHaveLength(8);
    });
});
