import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../test/fixtures";
import { ACCENT_COLOR, useArtworkColor, useVisualizerColor } from "./use-visualizer-color";

/** Pixels the fake canvas returns for each image URL. */
const pixels = new Map<string, number[][]>();
let failing = new Set<string>();
let noContext = false;

class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    crossOrigin = "";
    set src(url: string) {
        current = url;
        queueMicrotask(() => (failing.has(url) ? this.onerror?.() : this.onload?.()));
    }
}
let current = "";

beforeEach(() => {
    vi.stubGlobal("Image", FakeImage);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
        if (noContext) return null;
        return {
            drawImage: () => {},
            getImageData: () => {
                if (current.includes("tainted")) throw new Error("tainted");
                return { data: new Uint8ClampedArray((pixels.get(current) ?? []).flatMap(p => [...p, 255])) };
            },
        } as never;
    });
    failing = new Set();
    noContext = false;
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function color(url: string) {
    const hook = renderHook(() => useArtworkColor(url, "artwork"));
    await act(() => flush(5));
    return hook.result.current;
}

describe("useArtworkColor", () => {
    it("uses the image's most colorful pixels, lifting dark ones", async () => {
        pixels.set("blue", [
            [0, 0, 255],
            [10, 10, 10],
            [128, 128, 128],
        ]);
        expect(await color("blue")).toBe("rgb(0, 0, 255)");
        pixels.set("dark-red", [[100, 0, 0]]);
        expect(await color("dark-red")).toBe("rgb(200, 0, 0)");
    });

    it("falls back to the accent for grey, black, broken or unreadable images", async () => {
        pixels.set("grey", [[120, 120, 120]]);
        pixels.set("black", [[0, 0, 0]]);
        failing.add("broken");
        expect(await color("grey")).toBe(ACCENT_COLOR);
        expect(await color("black")).toBe(ACCENT_COLOR);
        expect(await color("broken")).toBe(ACCENT_COLOR);
        expect(await color("tainted")).toBe(ACCENT_COLOR);
        noContext = true;
        expect(await color("no-context")).toBe(ACCENT_COLOR);
    });

    it("remembers colors and starts from the cache", async () => {
        pixels.set("green", [[0, 255, 0]]);
        await color("green");
        const getContext = vi.mocked(HTMLCanvasElement.prototype.getContext);
        getContext.mockClear();
        const { result } = renderHook(() => useArtworkColor("green", "artwork"));
        expect(result.current).toBe("rgb(0, 255, 0)");
        expect(getContext).not.toHaveBeenCalled();
    });

    it("uses the accent when not following the artwork, or without one", async () => {
        pixels.set("cached", [[0, 255, 0]]);
        await color("cached");
        expect(renderHook(() => useArtworkColor("cached", "accent")).result.current).toBe(ACCENT_COLOR);
        expect(renderHook(() => useArtworkColor(null, "artwork")).result.current).toBe(ACCENT_COLOR);
    });

    it("ignores a result for artwork that changed meanwhile", async () => {
        pixels.set("one", [[255, 0, 0]]);
        pixels.set("two", [[0, 0, 255]]);
        const { result, rerender } = renderHook(({ url }) => useArtworkColor(url, "artwork"), { initialProps: { url: "one" } });
        rerender({ url: "two" });
        await act(() => flush(5));
        expect(result.current).toBe("rgb(0, 0, 255)");
    });
});

describe("useVisualizerColor", () => {
    it("is the accent without a track", () => {
        expect(renderHook(() => useVisualizerColor(undefined, "artwork")).result.current).toBe(ACCENT_COLOR);
    });
});
