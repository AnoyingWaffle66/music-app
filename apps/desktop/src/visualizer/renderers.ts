import type { VisualizerStyle } from "../settings";

const MIN_FREQ = 30;
const MAX_FREQ = 16000;

/**
 * Groups FFT bins into `out.length` log-spaced bands (each the average of the
 * bins in its range, or interpolated where a band is narrower than one bin).
 */
export function computeBands(spectrum: Float32Array, sampleRate: number, out: Float32Array): void {
    const count = out.length;
    const binCount = spectrum.length;
    const binHz = sampleRate / (binCount * 2);
    const maxFreq = Math.min(MAX_FREQ, sampleRate / 2);
    const ratio = maxFreq / MIN_FREQ;

    for (let band = 0; band < count; band++) {
        const lowHz = MIN_FREQ * Math.pow(ratio, band / count);
        const highHz = MIN_FREQ * Math.pow(ratio, (band + 1) / count);
        const low = lowHz / binHz;
        const high = highHz / binHz;

        let value: number;

        if (Math.floor(high) - Math.ceil(low) >= 1) {
            // The average is much steadier than the loudest bin.
            let sum = 0;
            let bins = 0;
            for (let i = Math.ceil(low); i <= Math.floor(high) && i < binCount; i++) {
                sum += spectrum[i];
                bins++;
            }
            value = bins > 0 ? sum / bins : 0;
        } else {
            const center = (low + high) / 2;
            const i = Math.min(Math.floor(center), binCount - 2);
            const t = center - i;
            value = spectrum[i] * (1 - t) + spectrum[i + 1] * t;
        }

        out[band] = value;
    }
}

export interface DrawInput {
    ctx: CanvasRenderingContext2D;
    /** CSS pixels; the context is already scaled for the device pixel ratio. */
    width: number;
    height: number;
    /** Smoothed band levels, 0..1. */
    bands: Float32Array;
    /** Smoothed waveform points to draw across the width, roughly -1..1. */
    wave: Float32Array;
    /** Multiplies the waveform's amplitude. */
    gain: number;
    color: string;
}

/**
 * The radial style's ring, as fractions of the canvas's shorter side. The
 * idle layout sizes the square card to fit inside the inner radius (see
 * `--viz-ring-card` in App.css).
 */
export const RADIAL_INNER = 0.27;
const RADIAL_LENGTH = 0.21;

function verticalGradient(ctx: CanvasRenderingContext2D, top: number, bottom: number, color: string) {
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, withAlpha(color, 0.35));
    return gradient;
}

/** `color` is a `rgb(r, g, b)` or `#rrggbb` string. */
export function withAlpha(color: string, alpha: number): string {
    if (color.startsWith("#") && color.length === 7) {
        const r = parseInt(color.slice(1, 3), 16);
        const g = parseInt(color.slice(3, 5), 16);
        const b = parseInt(color.slice(5, 7), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    return color.replace(/^rgb\((.*)\)$/, `rgba($1, ${alpha})`);
}

function drawBars({ ctx, width, height, bands, color }: DrawInput) {
    const count = bands.length;
    const slot = width / count;
    const barWidth = Math.max(1, slot * 0.7);
    const radius = Math.min(barWidth / 2, 4);

    ctx.fillStyle = verticalGradient(ctx, 0, height, color);
    ctx.beginPath();

    for (let i = 0; i < count; i++) {
        const barHeight = Math.max(2, bands[i] * height);
        ctx.roundRect(i * slot + (slot - barWidth) / 2, height - barHeight, barWidth, barHeight, [radius, radius, 0, 0]);
    }

    ctx.fill();
}

function drawMirrored({ ctx, width, height, bands, color }: DrawInput) {
    const count = bands.length;
    const slot = width / count;
    const barWidth = Math.max(1, slot * 0.7);
    const radius = Math.min(barWidth / 2, 4);
    const middle = height / 2;

    const gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, withAlpha(color, 0.35));
    gradient.addColorStop(0.5, color);
    gradient.addColorStop(1, withAlpha(color, 0.35));

    ctx.fillStyle = gradient;
    ctx.beginPath();

    for (let i = 0; i < count; i++) {
        const half = Math.max(1, bands[i] * middle);
        ctx.roundRect(i * slot + (slot - barWidth) / 2, middle - half, barWidth, half * 2, radius);
    }

    ctx.fill();
}

/**
 * The waveform's glow: wider, fainter strokes under the line. Much cheaper
 * than `shadowBlur`, which blurs the whole stroke on every frame.
 */
const WAVE_GLOW = [
    { width: 14, alpha: 0.06 },
    { width: 9, alpha: 0.1 },
    { width: 5.5, alpha: 0.2 },
];
const WAVE_LINE_WIDTH = 2.5;

function drawWave({ ctx, width, height, wave, gain, color }: DrawInput) {
    const middle = height / 2;
    const count = wave.length;
    const path = new Path2D();

    if (count < 2) {
        path.moveTo(0, middle);
        path.lineTo(width, middle);
    } else {
        const x = (i: number) => (i / (count - 1)) * width;
        const y = (i: number) => middle - Math.max(-1, Math.min(1, wave[i] * gain)) * middle * 0.9;

        // A smooth curve through the midpoints between points.
        let previousX = x(0);
        let previousY = y(0);
        path.moveTo(previousX, previousY);

        for (let i = 1; i < count; i++) {
            const currentX = x(i);
            const currentY = y(i);
            path.quadraticCurveTo(previousX, previousY, (previousX + currentX) / 2, (previousY + currentY) / 2);
            previousX = currentX;
            previousY = currentY;
        }

        path.lineTo(previousX, previousY);
    }

    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    for (const glow of WAVE_GLOW) {
        ctx.lineWidth = glow.width;
        ctx.strokeStyle = withAlpha(color, glow.alpha);
        ctx.stroke(path);
    }

    ctx.lineWidth = WAVE_LINE_WIDTH;
    ctx.strokeStyle = color;
    ctx.stroke(path);
}

function drawRadial({ ctx, width, height, bands, color }: DrawInput) {
    const size = Math.min(width, height);
    const cx = width / 2;
    const cy = height / 2;
    const inner = size * RADIAL_INNER;
    const maxLength = size * RADIAL_LENGTH;
    const count = bands.length;
    // Lows at the top, mirrored down both sides.
    const spokes = count * 2;
    const lineWidth = Math.max(1.5, ((2 * Math.PI * inner) / spokes) * 0.55);

    ctx.strokeStyle = withAlpha(color, 0.25);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, inner - 6, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = "round";
    ctx.beginPath();

    for (let s = 0; s < spokes; s++) {
        const band = s < count ? s : spokes - 1 - s;
        const angle = -Math.PI / 2 + ((s + 0.5) / spokes) * Math.PI * 2;
        const length = 2 + bands[band] * maxLength;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);

        ctx.moveTo(cx + cos * inner, cy + sin * inner);
        ctx.lineTo(cx + cos * (inner + length), cy + sin * (inner + length));
    }

    ctx.stroke();
}

export const RENDERERS: Record<VisualizerStyle, (input: DrawInput) => void> = {
    bars: drawBars,
    mirrored: drawMirrored,
    wave: drawWave,
    radial: drawRadial,
};
