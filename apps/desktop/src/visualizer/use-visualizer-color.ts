import { useEffect, useState } from "react";

import { useTrackArtwork } from "../components/cover-art/CoverArt";
import type { VisualizerColor } from "../settings";

/** The app's accent (the progress bar's red). */
export const ACCENT_COLOR = "#ff0000";

const colorCache = new Map<string, string | null>();

/**
 * A bright, saturated color from the image: the average of its most colorful
 * pixels, lightened if it would be too dark to see. Null if the image can't be
 * read (or has no color, e.g. black and white).
 */
function extractColor(src: string): Promise<string | null> {
    return new Promise(resolve => {
        const image = new Image();
        image.crossOrigin = "anonymous";

        image.onload = () => {
            try {
                const size = 24;
                const canvas = document.createElement("canvas");
                canvas.width = size;
                canvas.height = size;

                const ctx = canvas.getContext("2d", { willReadFrequently: true });
                if (!ctx) return resolve(null);

                ctx.drawImage(image, 0, 0, size, size);
                const { data } = ctx.getImageData(0, 0, size, size);

                const pixels: { r: number; g: number; b: number; saturation: number }[] = [];

                for (let i = 0; i < data.length; i += 4) {
                    const r = data[i];
                    const g = data[i + 1];
                    const b = data[i + 2];
                    const max = Math.max(r, g, b);
                    const min = Math.min(r, g, b);
                    const saturation = max === 0 ? 0 : (max - min) / max;

                    // Skip near-black pixels, whose hue is mostly noise.
                    if (max > 40) pixels.push({ r, g, b, saturation: saturation * (max / 255) });
                }

                pixels.sort((a, b) => b.saturation - a.saturation);
                const top = pixels.slice(0, Math.max(1, Math.floor(pixels.length * 0.15)));

                if (top.length === 0 || top[0].saturation < 0.15) return resolve(null);

                let r = 0;
                let g = 0;
                let b = 0;

                for (const pixel of top) {
                    r += pixel.r;
                    g += pixel.g;
                    b += pixel.b;
                }

                r /= top.length;
                g /= top.length;
                b /= top.length;

                // Lift dark colors so they show on the dimmed backdrop.
                const max = Math.max(r, g, b);
                const lift = max < 200 ? 200 / Math.max(max, 1) : 1;

                resolve(`rgb(${Math.round(Math.min(255, r * lift))}, ${Math.round(Math.min(255, g * lift))}, ${Math.round(Math.min(255, b * lift))})`);
            } catch {
                // A cross-origin image taints the canvas.
                resolve(null);
            }
        };

        image.onerror = () => resolve(null);
        image.src = src;
    });
}

/** Picks a color from an artwork URL; falls back to the accent. */
export function useArtworkColor(artwork: string | null | undefined, mode: VisualizerColor): string {
    const [color, setColor] = useState<string | null>(() =>
        artwork ? (colorCache.get(artwork) ?? null) : null
    );

    useEffect(() => {
        if (mode !== "artwork" || !artwork) {
            setColor(null);
            return;
        }

        const cached = colorCache.get(artwork);

        if (cached !== undefined) {
            setColor(cached);
            return;
        }

        let cancelled = false;

        void extractColor(artwork).then(result => {
            colorCache.set(artwork, result);
            if (!cancelled) setColor(result);
        });

        return () => {
            cancelled = true;
        };
    }, [artwork, mode]);

    return mode === "artwork" && color ? color : ACCENT_COLOR;
}

/** The visualizer color for a track, per the color setting. */
export function useVisualizerColor(trackUri: string | undefined, mode: VisualizerColor): string {
    const artwork = useTrackArtwork(mode === "artwork" ? trackUri : undefined);
    return useArtworkColor(artwork, mode);
}
