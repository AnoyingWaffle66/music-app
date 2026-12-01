import { useEffect, useRef } from "react";

import type { VisualizerSettings, VisualizerStyle } from "../settings";
import type { AudioFrame, FrameSource } from "./audio-frames";
import { computeBands, RENDERERS } from "./renderers";
import "./Visualizer.css";

interface VisualizerProps {
    frames: FrameSource;
    style: VisualizerStyle;
    settings: Pick<VisualizerSettings, "barCount" | "sensitivity" | "smoothing">;
    color: string;
    /** While false, stops listening for frames and keeps the last one drawn (e.g. while fading out). */
    active?: boolean;
    className?: string;
}

/** Share of a rise kept from the previous level; keeps bars from snapping up. */
const ATTACK_KEEP = 0.6;

/** Samples drawn by the waveform style (about 23 ms at 44.1 kHz). */
const WAVE_SAMPLES = 1024;
/** Horizontal pixels per waveform point. */
const WAVE_PIXELS_PER_POINT = 4;

/**
 * The first rising zero-crossing in the first half of the buffer, so each
 * frame's waveform starts at the same phase instead of sliding sideways.
 */
function findTrigger(samples: Float32Array): number {
    const limit = Math.max(0, samples.length - WAVE_SAMPLES);

    for (let i = 1; i < limit; i++) {
        if (samples[i - 1] < 0 && samples[i] >= 0) return i;
    }

    return 0;
}

/** Averages `WAVE_SAMPLES` samples from the trigger into `out.length` points. */
function waveformPoints(samples: Float32Array, out: Float32Array): void {
    const start = findTrigger(samples);
    const perPoint = WAVE_SAMPLES / out.length;

    for (let p = 0; p < out.length; p++) {
        const from = start + Math.floor(p * perPoint);
        const to = Math.max(from + 1, start + Math.floor((p + 1) * perPoint));
        let sum = 0;

        for (let i = from; i < to; i++) sum += samples[i] ?? 0;

        out[p] = sum / (to - from);
    }
}

/** A canvas that draws `frames` in the chosen style, sized to its container. */
export function Visualizer({ frames, style, settings, color, active = true, className }: VisualizerProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const sizeRef = useRef({ width: 0, height: 0 });
    const levels = useRef(new Float32Array(settings.barCount));
    const wave = useRef(new Float32Array(0));
    const props = useRef({ style, settings, color });
    props.current = { style, settings, color };

    if (levels.current.length !== settings.barCount) {
        levels.current = new Float32Array(settings.barCount);
    }

    const draw = useRef((frame: AudioFrame | null) => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d");
        const { width, height } = sizeRef.current;

        if (!canvas || !ctx || width === 0 || height === 0) return;

        const { style, settings, color } = props.current;
        const smoothed = levels.current;

        const pointCount = Math.max(2, Math.round(width / WAVE_PIXELS_PER_POINT));
        if (wave.current.length !== pointCount) wave.current = new Float32Array(pointCount);

        if (frame) {
            const bands = new Float32Array(smoothed.length);
            computeBands(frame.spectrum, frame.sampleRate, bands);

            for (let i = 0; i < bands.length; i++) {
                const target = Math.min(1, bands[i] * settings.sensitivity);
                const keep = target > smoothed[i] ? ATTACK_KEEP : settings.smoothing;
                smoothed[i] = smoothed[i] * keep + target * (1 - keep);
            }

            if (style === "wave") {
                const points = new Float32Array(pointCount);
                waveformPoints(frame.waveform, points);

                // Blend toward the new shape so it flows rather than flickers.
                const keep = settings.smoothing * 0.85;
                const current = wave.current;
                for (let i = 0; i < pointCount; i++) {
                    current[i] = current[i] * keep + points[i] * (1 - keep);
                }
            }
        }

        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        RENDERERS[style]({
            ctx,
            width,
            height,
            bands: smoothed,
            wave: wave.current,
            gain: settings.sensitivity,
            color,
        });
    });

    // Match the canvas's backing store to its displayed size.
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const observer = new ResizeObserver(([entry]) => {
            const { width, height } = entry.contentRect;
            const dpr = window.devicePixelRatio || 1;

            sizeRef.current = { width, height };
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            draw.current(null);
        });

        observer.observe(canvas);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        if (!active) return;

        return frames(frame => draw.current(frame));
    }, [frames, active]);

    // Redraw right away when the look changes, even while paused.
    useEffect(() => {
        draw.current(null);
    }, [style, color, settings.barCount]);

    return <canvas ref={canvasRef} className={"visualizer" + (className ? ` ${className}` : "")} aria-hidden="true" />;
}
