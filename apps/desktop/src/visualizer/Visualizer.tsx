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

/** Share of a rise kept from the previous level; low so beats hit right away. */
const ATTACK_KEEP = 0.35;

/** A canvas that draws `frames` in the chosen style, sized to its container. */
export function Visualizer({ frames, style, settings, color, active = true, className }: VisualizerProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const sizeRef = useRef({ width: 0, height: 0 });
    const lastFrame = useRef<AudioFrame | null>(null);
    const levels = useRef(new Float32Array(settings.barCount));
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

        if (frame) {
            const bands = new Float32Array(smoothed.length);
            computeBands(frame.spectrum, frame.sampleRate, bands);

            for (let i = 0; i < bands.length; i++) {
                const target = Math.min(1, bands[i] * settings.sensitivity);
                const keep = target > smoothed[i] ? ATTACK_KEEP : settings.smoothing;
                smoothed[i] = smoothed[i] * keep + target * (1 - keep);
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
            // Redraws without a new frame (resize, style change) reuse the last one.
            waveform: (frame ?? lastFrame.current)?.waveform ?? new Float32Array(0),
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

        return frames(frame => {
            lastFrame.current = frame;
            draw.current(frame);
        });
    }, [frames, active]);

    // Redraw right away when the look changes, even while paused.
    useEffect(() => {
        draw.current(null);
    }, [style, color, settings.barCount]);

    return <canvas ref={canvasRef} className={"visualizer" + (className ? ` ${className}` : "")} aria-hidden="true" />;
}
