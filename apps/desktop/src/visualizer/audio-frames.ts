import { invoke } from "@tauri-apps/api/core";

import { PlaybackState } from "../enums/PlaybackState";
import type { PlaybackControllerDesktop } from "../playback-controller";
import { fft, hannWindow } from "./fft";

/** One analysed slice of the audio that's playing. */
export interface AudioFrame {
    /** Mono time-domain samples, roughly -1..1. */
    waveform: Float32Array;
    /** Per-FFT-bin level, 0..1 (dB scale, tilted so highs aren't drowned out). */
    spectrum: Float32Array;
    sampleRate: number;
    /** False for the silent frames sent while paused. */
    playing: boolean;
}

export type FrameListener = (frame: AudioFrame) => void;

/** A stream of frames: subscribe, get an unsubscribe function back. */
export type FrameSource = (listener: FrameListener) => () => void;

const FFT_SIZE = 2048;
const MIN_DB = -80;
const MAX_DB = -8;
/** dB added per octave above 1 kHz (removed below), since music is louder down low. */
const TILT_DB_PER_OCTAVE = 2;
/** >1 pushes quiet levels down so peaks stand out instead of everything sitting high. */
const LEVEL_CURVE = 1.6;
/** Silent frames are sent this long after pausing so visualizers can fall to zero, then nothing. */
const SILENT_TAIL_MS = 1500;

const SILENT: AudioFrame = {
    waveform: new Float32Array(FFT_SIZE),
    spectrum: new Float32Array(FFT_SIZE / 2),
    sampleRate: 44100,
    playing: false,
};

function analyse(buffer: ArrayBuffer): AudioFrame {
    const view = new Float32Array(buffer);
    const sampleRate = view[0] || 44100;
    const waveform = view.slice(1, 1 + FFT_SIZE);

    const re = new Float32Array(FFT_SIZE);
    const im = new Float32Array(FFT_SIZE);
    const window = hannWindow(FFT_SIZE);

    for (let i = 0; i < FFT_SIZE; i++) re[i] = (waveform[i] ?? 0) * window[i];

    fft(re, im);

    const bins = FFT_SIZE / 2;
    const spectrum = new Float32Array(bins);
    // Hann window halves the amplitude; scale so a full-scale sine is ~0 dB.
    const scale = 4 / FFT_SIZE;

    for (let i = 1; i < bins; i++) {
        const magnitude = Math.hypot(re[i], im[i]) * scale;
        const freq = (i * sampleRate) / FFT_SIZE;
        const db = 20 * Math.log10(magnitude + 1e-12) + TILT_DB_PER_OCTAVE * Math.log2(freq / 1000);

        const linear = Math.min(1, Math.max(0, (db - MIN_DB) / (MAX_DB - MIN_DB)));
        spectrum[i] = Math.pow(linear, LEVEL_CURVE);
    }

    return { waveform, spectrum, sampleRate, playing: true };
}

/* ---------- Shared live loop ---------- */

const listeners = new Set<FrameListener>();
let controller: PlaybackControllerDesktop | null = null;
let rafId: number | null = null;
let inFlight = false;
let pausedSince: number | null = null;

function emit(frame: AudioFrame) {
    listeners.forEach(listener => listener(frame));
}

function tick(now: number) {
    rafId = requestAnimationFrame(tick);

    const playing = controller?.getSnapshot().state === PlaybackState.PLAYING;

    if (!playing) {
        pausedSince ??= now;
        if (now - pausedSince < SILENT_TAIL_MS) emit(SILENT);
        return;
    }

    pausedSince = null;

    if (inFlight) return;
    inFlight = true;

    invoke<ArrayBuffer>("get_visualizer_samples")
        .then(buffer => {
            if (listeners.size > 0) emit(analyse(buffer));
        })
        .catch(error => console.error("Visualizer samples failed:", error))
        .finally(() => {
            inFlight = false;
        });
}

/**
 * Frames of the audio that's playing. Every subscriber shares one polling
 * loop, which only runs while something is subscribed.
 */
export function liveFrameSource(playback: PlaybackControllerDesktop): FrameSource {
    return listener => {
        controller = playback;
        listeners.add(listener);

        if (rafId === null) {
            pausedSince = null;
            rafId = requestAnimationFrame(tick);
        }

        return () => {
            listeners.delete(listener);

            if (listeners.size === 0 && rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
        };
    };
}

/* ---------- Synthetic frames (Settings previews) ---------- */

/** Made-up music-like frames, for previews that shouldn't depend on playback. */
export const syntheticFrameSource: FrameSource = listener => {
    let id = requestAnimationFrame(function loop(now) {
        id = requestAnimationFrame(loop);

        const t = now / 1000;
        const bins = FFT_SIZE / 2;
        const spectrum = new Float32Array(bins);
        const waveform = new Float32Array(FFT_SIZE);
        const beat = Math.pow(Math.max(0, Math.sin(t * Math.PI * 2)), 6);

        for (let i = 1; i < bins; i++) {
            const octave = Math.log2(i);
            const shape = 0.75 - octave * 0.045;
            const wobble =
                0.12 * Math.sin(t * 3.1 + octave * 1.7) +
                0.08 * Math.sin(t * 5.3 - octave * 2.9) +
                (octave < 4 ? 0.2 * beat : 0);

            spectrum[i] = Math.min(1, Math.max(0, shape + wobble));
        }

        for (let i = 0; i < FFT_SIZE; i++) {
            const x = i / FFT_SIZE;
            waveform[i] =
                0.35 * Math.sin(x * 40 + t * 6) +
                0.15 * Math.sin(x * 130 - t * 9) +
                0.2 * beat * Math.sin(x * 12);
        }

        listener({ waveform, spectrum, sampleRate: 44100, playing: true });
    });

    return () => cancelAnimationFrame(id);
};
