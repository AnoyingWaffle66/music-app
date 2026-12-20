import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisualizerBarCount, VisualizerStyle } from "../settings";
import type { AudioFrame, FrameListener, FrameSource } from "./audio-frames";
import type { DrawInput } from "./renderers";
import { Visualizer } from "./Visualizer";

const drawn = vi.hoisted(() => [] as { style: string; input: DrawInput }[]);
vi.mock("./renderers", async importOriginal => {
    const real = await importOriginal<typeof import("./renderers")>();
    const record = (style: string) => (input: DrawInput) =>
        void drawn.push({ style, input: { ...input, bands: input.bands.slice(), wave: input.wave.slice() } });
    return { ...real, RENDERERS: { bars: record("bars"), mirrored: record("mirrored"), wave: record("wave"), radial: record("radial") } };
});

/** A ResizeObserver whose size changes the test reports. */
class FakeResizeObserver {
    static all: FakeResizeObserver[] = [];
    disconnected = false;
    constructor(private readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.all.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {
        this.disconnected = true;
    }
    resize(width: number, height: number) {
        act(() => this.callback([{ contentRect: { width, height } } as ResizeObserverEntry], this as unknown as ResizeObserver));
    }
}

/** A frame source the test pushes frames through. */
function source() {
    const listeners = new Set<FrameListener>();
    const frames: FrameSource = listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    };
    return { frames, listeners, emit: (frame: AudioFrame) => listeners.forEach(l => l(frame)) };
}

const frame = (level: number, waveform = new Float32Array(2048)): AudioFrame => ({
    spectrum: new Float32Array(1024).fill(level),
    waveform,
    sampleRate: 44100,
    playing: true,
});

// The component draws any number of bars; 16 (not a setting option) keeps the numbers small.
const settings = { barCount: 16 as VisualizerBarCount, sensitivity: 0.5, smoothing: 0.8 };
const ctx = { setTransform: vi.fn(), clearRect: vi.fn() };
let now = 0;

beforeEach(() => {
    drawn.length = 0;
    FakeResizeObserver.all = [];
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    window.devicePixelRatio = 2;
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.devicePixelRatio = 1;
});

function visualizer(style: VisualizerStyle = "bars", extra: Partial<Parameters<typeof Visualizer>[0]> = {}) {
    const src = source();
    const props = { frames: src.frames, style, settings, color: "#fff", ...extra };
    const result = render(<Visualizer {...props} />);
    const observer = FakeResizeObserver.all[0];
    return { ...result, ...src, observer, props, canvas: document.querySelector("canvas")! };
}

const last = () => drawn[drawn.length - 1];

describe("Visualizer", () => {
    it("draws nothing until it has a size, then matches the canvas to it", () => {
        const { observer, canvas } = visualizer("bars", { className: "extra" });
        expect(canvas).toHaveClass("visualizer extra");
        expect(drawn).toHaveLength(0);
        observer.resize(200, 100);
        expect([canvas.width, canvas.height]).toEqual([400, 200]);
        expect(ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0);
        expect(last()).toMatchObject({ style: "bars", input: { width: 200, height: 100, gain: 0.5, color: "#fff" } });
        expect([...last().input.bands]).toEqual(new Array(16).fill(0));
    });

    it("draws nothing without a 2D context", () => {
        vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
        visualizer().observer.resize(200, 100);
        expect(drawn).toHaveLength(0);
    });

    it("rises quickly toward a louder frame and falls back by the smoothing setting", () => {
        const { observer, emit } = visualizer();
        observer.resize(200, 100);
        // Full spectrum at sensitivity 0.5: every band aims for 0.5.
        emit(frame(1));
        expect(last().input.bands[0]).toBeCloseTo(0.5 * 0.4);
        // One reference frame (1/240 s) later, the same again.
        now += 1000 / 240;
        emit(frame(1));
        expect(last().input.bands[0]).toBeCloseTo(0.2 * 0.6 + 0.5 * 0.4);
        // Silence: falls by the smoothing setting per reference frame.
        now += (1000 / 240) * 2;
        emit(frame(0));
        expect(last().input.bands[0]).toBeCloseTo(0.32 * 0.8 ** 2);
    });

    it("caps how much a long gap between frames counts for", () => {
        const { observer, emit } = visualizer();
        observer.resize(200, 100);
        emit(frame(1));
        now += 5000;
        emit(frame(0));
        expect(last().input.bands[0]).toBeCloseTo(0.2 * 0.8 ** 24);
    });

    it("clamps bands at full height", () => {
        const { observer, emit } = visualizer("bars", { settings: { ...settings, sensitivity: 3 } });
        observer.resize(200, 100);
        emit(frame(1));
        expect(last().input.bands[0]).toBeCloseTo(0.4);
    });

    it("lines the waveform up on its first rising zero crossing", () => {
        const { observer, emit } = visualizer("wave");
        observer.resize(200, 100);
        expect(last().input.wave).toHaveLength(50);
        // Negative for 10 samples, then positive: the trigger skips the dip.
        const waveform = new Float32Array(2048).fill(1).fill(-1, 0, 10);
        emit(frame(0, waveform));
        const keep = 0.8 * 0.85;
        expect([...last().input.wave].every(v => Math.abs(v - (1 - keep)) < 1e-6)).toBe(true);
    });

    it("starts the waveform at the first sample when no crossing is in range", () => {
        const { observer, emit } = visualizer("wave");
        observer.resize(8, 100);
        // 2 points; samples -1 for the first 512, +1 after.
        const waveform = new Float32Array(2048).fill(-1).fill(1, 512);
        emit(frame(0, waveform));
        const scale = 1 - 0.8 * 0.85;
        // The first sample isn't a crossing, and the one at 512 is (it's in range).
        expect([...last().input.wave].map(v => v / scale)).toEqual([expect.closeTo(1), expect.closeTo(1)]);
        const flat = new Float32Array(2048).fill(-1);
        now += 1000 / 240;
        emit(frame(0, flat));
        expect(last().input.wave[0]).toBeLessThan(scale);
    });

    it("stops listening while inactive and starts again when active", () => {
        const { observer, listeners, rerender, props, emit } = visualizer();
        observer.resize(200, 100);
        expect(listeners.size).toBe(1);
        rerender(<Visualizer {...props} active={false} />);
        expect(listeners.size).toBe(0);
        const count = drawn.length;
        emit(frame(1));
        expect(drawn).toHaveLength(count);
        rerender(<Visualizer {...props} active />);
        expect(listeners.size).toBe(1);
    });

    it("redraws when the look changes, resizing the bands for a new bar count", () => {
        const { observer, rerender, props } = visualizer();
        observer.resize(200, 100);
        rerender(<Visualizer {...props} style="radial" color="#f00" settings={{ ...settings, barCount: 32 }} />);
        expect(last()).toMatchObject({ style: "radial", input: { color: "#f00" } });
        expect(last().input.bands).toHaveLength(32);
    });

    it("stops observing its size when removed", () => {
        const { observer, unmount } = visualizer();
        unmount();
        expect(observer.disconnected).toBe(true);
    });
});
