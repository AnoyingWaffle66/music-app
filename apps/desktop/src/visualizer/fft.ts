/**
 * In-place iterative radix-2 FFT. `re` and `im` must have the same
 * power-of-two length.
 */
export function fft(re: Float32Array, im: Float32Array): void {
    const n = re.length;

    // Bit-reversal permutation.
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;

        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;

        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }

    for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const angle = (-2 * Math.PI) / size;
        const stepRe = Math.cos(angle);
        const stepIm = Math.sin(angle);

        for (let start = 0; start < n; start += size) {
            let wRe = 1;
            let wIm = 0;

            for (let k = 0; k < half; k++) {
                const a = start + k;
                const b = a + half;
                const tRe = re[b] * wRe - im[b] * wIm;
                const tIm = re[b] * wIm + im[b] * wRe;

                re[b] = re[a] - tRe;
                im[b] = im[a] - tIm;
                re[a] += tRe;
                im[a] += tIm;

                const nextRe = wRe * stepRe - wIm * stepIm;
                wIm = wRe * stepIm + wIm * stepRe;
                wRe = nextRe;
            }
        }
    }
}

const hannCache = new Map<number, Float32Array>();

export function hannWindow(n: number): Float32Array {
    let window = hannCache.get(n);

    if (!window) {
        window = new Float32Array(n);
        for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
        hannCache.set(n, window);
    }

    return window;
}
