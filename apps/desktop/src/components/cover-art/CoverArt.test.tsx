import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../test/fixtures";
import { invokeCalls, onInvoke } from "../../test/tauri";
import { artworkVersion, CoverArt, invalidateTrackArtwork, loadTrackArtwork, useArtworkVersion, useTrackArtwork } from "./CoverArt";

let n = 0;
const uri = () => `/m/cover-${++n}.mp3`;

beforeEach(() => {
    vi.useFakeTimers();
    onInvoke("get_track_artwork", (args: { path: string; small: boolean }) => `/cache/${args.path.split("/").pop()}${args.small ? "-small" : ""}.jpg`);
});

describe("loadTrackArtwork", () => {
    it("looks artwork up once and caches it", async () => {
        const u = uri();
        const src = await loadTrackArtwork(u);
        expect(src).toContain("asset://localhost/");
        expect(await loadTrackArtwork(u)).toBe(src);
        expect(invokeCalls("get_track_artwork")).toHaveLength(1);
    });

    it("shares a pending lookup", async () => {
        const u = uri();
        const [x, y] = [loadTrackArtwork(u, true), loadTrackArtwork(u, true)];
        expect(await x).toBe(await y);
        expect(invokeCalls("get_track_artwork")).toEqual([{ path: u, small: true }]);
    });

    it("uses a loaded full cover for a thumbnail", async () => {
        const u = uri();
        const full = await loadTrackArtwork(u);
        expect(await loadTrackArtwork(u, true)).toBe(full);
    });

    it("caches no artwork as null", async () => {
        onInvoke("get_track_artwork", null);
        const u = uri();
        expect(await loadTrackArtwork(u)).toBeNull();
        expect(await loadTrackArtwork(u)).toBeNull();
        expect(invokeCalls("get_track_artwork")).toHaveLength(1);
    });

    it("looks again when the cover changed during a lookup", async () => {
        const u = uri();
        let release!: (v: string) => void;
        onInvoke("get_track_artwork", () => new Promise(r => (release = r)));
        const loading = loadTrackArtwork(u);
        invalidateTrackArtwork(u);
        onInvoke("get_track_artwork", "/cache/new.jpg");
        release("/cache/old.jpg");
        expect(await loading).toContain("new.jpg");
    });
});

describe("invalidateTrackArtwork", () => {
    it("bumps the version and can set the new image right away", async () => {
        const u = uri();
        const listener = renderHook(() => useArtworkVersion(u));
        const before = artworkVersion(u);
        act(() => invalidateTrackArtwork(u, "data:new"));
        expect(listener.result.current).toBe(before + 1);
        expect(await loadTrackArtwork(u)).toBe("data:new");
        expect(invokeCalls("get_track_artwork")).toEqual([]);
        expect(renderHook(() => useArtworkVersion()).result.current).toBe(0);
    });
});

describe("useTrackArtwork", () => {
    it("loads after a short delay, skipping rows that scroll past", async () => {
        const u = uri();
        const { result, unmount } = renderHook(() => useTrackArtwork(u));
        expect(result.current).toBeUndefined();
        await act(() => vi.advanceTimersByTimeAsync(75));
        await act(flush);
        expect(result.current).toContain("cover-");

        const quick = uri();
        const fast = renderHook(() => useTrackArtwork(quick));
        fast.unmount();
        await vi.advanceTimersByTimeAsync(200);
        expect(invokeCalls("get_track_artwork").map(a => a!.path)).not.toContain(quick);
        unmount();
    });

    it("is null without a track, and skips the lookup when disabled", () => {
        expect(renderHook(() => useTrackArtwork(undefined)).result.current).toBeNull();
        const u = uri();
        expect(renderHook(() => useTrackArtwork(u, false)).result.current).toBeUndefined();
    });

    it("shows nothing after a failed lookup", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("get_track_artwork", () => Promise.reject("broken"));
        const u = uri();
        const { result } = renderHook(() => useTrackArtwork(u));
        await act(() => vi.advanceTimersByTimeAsync(75));
        await act(flush);
        expect(result.current).toBeNull();
        error.mockRestore();
    });
});

describe("<CoverArt>", () => {
    it("shows the placeholder, then the image", async () => {
        const u = uri();
        const { container } = render(<CoverArt trackUri={u} width={40} height={40} alt="Art" />);
        expect(container.querySelector(".cover-art__placeholder")).not.toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(75));
        await act(flush);
        const img = screen.getByAltText("Art");
        expect(img.getAttribute("src")).toContain("-small.jpg");
        fireEvent.error(img);
        expect(container.querySelector(".cover-art__placeholder")).not.toBeNull();
    });

    it("uses a given image, filling its container", () => {
        const { container } = render(<CoverArt src="https://img" fill className="big" />);
        expect(screen.getByRole("img").getAttribute("src")).toBe("https://img");
        expect((container.firstChild as HTMLElement).style.width).toBe("100%");
        expect(container.firstChild).toHaveClass("cover-art big");
        render(<CoverArt src={null} />);
    });
});
