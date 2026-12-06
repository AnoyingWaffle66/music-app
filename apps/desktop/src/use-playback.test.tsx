import { act, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlaybackProvider, usePlayback } from "./playback-context";
import { testController } from "./test/controller";
import { usePlaybackSelector } from "./use-playback";

const selectVolume = (s: { volume: number }) => ({ volume: s.volume });

describe("usePlaybackSelector", () => {
    it("re-renders only when the selected fields change", async () => {
        const controller = testController();
        let renders = 0;
        const { result } = renderHook(() => {
            renders++;
            return usePlaybackSelector(controller, selectVolume);
        });
        const first = result.current;
        await act(() => controller.setVolume(0.4));
        expect(result.current).toEqual({ volume: 0.4 });
        const count = renders;
        act(() => controller.setLooping(true));
        expect(renders).toBe(count);
        expect(result.current).not.toBe(first);
    });
});

describe("usePlayback", () => {
    it("gives the provided controller and needs a provider", () => {
        const controller = testController();
        function Show() {
            return <span>{usePlayback().controller === controller ? "same" : "other"}</span>;
        }
        render(
            <PlaybackProvider value={{ controller, actions: {} as never }}>
                <Show />
            </PlaybackProvider>
        );
        expect(screen.getByText("same")).toBeInTheDocument();
        vi.spyOn(console, "error").mockImplementation(() => {});
        expect(() => renderHook(() => usePlayback())).toThrow("usePlayback must be used inside PlaybackProvider");
        vi.restoreAllMocks();
    });
});
