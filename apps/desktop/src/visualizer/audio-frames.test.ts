import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../enums/PlaybackState";
import { flush } from "../test/fixtures";
import { invokeCalls, onInvoke } from "../test/tauri";
import type { AudioFrame } from "./audio-frames";

/** A hand-cranked requestAnimationFrame. */
const raf = {
    callbacks: new Map<number, FrameRequestCallback>(),
    next: 0,
    step(now: number) {
        const due = [...raf.callbacks];
        raf.callbacks.clear();
        for (const [, callback] of due) callback(now);
    },
};

let m: typeof import("./audio-frames");

beforeEach(async () => {
    raf.callbacks.clear();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        raf.callbacks.set(++raf.next, cb);
        return raf.next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => raf.callbacks.delete(id));
    vi.resetModules();
    m = await import("./audio-frames");
});

afterEach(() => vi.unstubAllGlobals());

const player = (state: PlaybackState) => ({ getSnapshot: () => ({ state }) }) as never;

/** Samples as the backend sends them: the sample rate, then the audio. */
function sine(freq: number, sampleRate = 48000): ArrayBuffer {
    const data = new Float32Array(1 + 2048);
    data[0] = sampleRate;
    for (let i = 0; i < 2048; i++) data[1 + i] = Math.sin((2 * Math.PI * freq * i) / sampleRate);
    return data.buffer;
}

describe("liveFrameSource", () => {
    it("analyses the playing audio, at most 60 times a second", async () => {
        onInvoke("get_visualizer_samples", sine(1000));
        const frames: AudioFrame[] = [];
        const stop = m.liveFrameSource(player(PlaybackState.PLAYING))(frame => frames.push({ ...frame, spectrum: frame.spectrum.slice() }));
        raf.step(0);
        raf.step(5); // Too soon.
        await flush();
        expect(invokeCalls("get_visualizer_samples")).toHaveLength(1);
        expect(frames).toHaveLength(1);
        const { spectrum, sampleRate, playing } = frames[0];
        expect([sampleRate, playing]).toEqual([48000, true]);
        // 1 kHz at 48 kHz over 2048 samples lands in bin ~43.
        const peak = spectrum.indexOf(Math.max(...spectrum));
        expect(Math.abs(peak - 43)).toBeLessThanOrEqual(1);
        expect(spectrum[400]).toBeLessThan(spectrum[peak]);
        stop();
        expect(raf.callbacks.size).toBe(0);
    });

    it("asks for one batch of samples at a time", async () => {
        let release!: (b: ArrayBuffer) => void;
        onInvoke("get_visualizer_samples", () => new Promise(r => (release = r)));
        const stop = m.liveFrameSource(player(PlaybackState.PLAYING))(() => {});
        raf.step(0);
        raf.step(20);
        expect(invokeCalls("get_visualizer_samples")).toHaveLength(1);
        release(new Float32Array(10).buffer);
        await flush();
        raf.step(40);
        expect(invokeCalls("get_visualizer_samples")).toHaveLength(2);
        stop();
    });

    it("sends silence for a moment after pausing, then nothing", () => {
        const frames: boolean[] = [];
        const stop = m.liveFrameSource(player(PlaybackState.PAUSED))(frame => frames.push(frame.playing));
        raf.step(0);
        raf.step(1000);
        raf.step(1600);
        expect(frames).toEqual([false, false]);
        stop();
    });

    it("shares one loop and logs failed reads", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("get_visualizer_samples", () => Promise.reject("x"));
        const source = m.liveFrameSource(player(PlaybackState.PLAYING));
        const stopA = source(() => {});
        const stopB = source(() => {});
        expect(raf.callbacks.size).toBe(1);
        raf.step(0);
        await flush();
        expect(error).toHaveBeenCalled();
        stopA();
        expect(raf.callbacks.size).toBe(1);
        stopB();
        stopB();
        error.mockRestore();
    });

    it("drops samples that arrive after everyone left", async () => {
        let release!: (b: ArrayBuffer) => void;
        onInvoke("get_visualizer_samples", () => new Promise(r => (release = r)));
        const listener = vi.fn();
        const stop = m.liveFrameSource(player(PlaybackState.PLAYING))(listener);
        raf.step(0);
        stop();
        release(sine(440));
        await flush();
        expect(listener).not.toHaveBeenCalled();
    });
});

describe("syntheticFrameSource", () => {
    it("makes music-like frames in range until stopped", () => {
        const frames: number[] = [];
        const stop = m.syntheticFrameSource(frame => {
            expect(frame.spectrum.every(v => v >= 0 && v <= 1)).toBe(true);
            frames.push(frame.waveform[100]);
        });
        raf.step(0);
        raf.step(1);
        raf.step(250);
        expect(frames).toHaveLength(2);
        expect(frames[0]).not.toBe(frames[1]);
        stop();
        expect(raf.callbacks.size).toBe(0);
    });
});
