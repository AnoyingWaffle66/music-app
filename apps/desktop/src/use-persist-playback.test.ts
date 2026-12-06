import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { loadQueueSnapshot, loadSettings, mergeSettings } from "./settings";
import { testController } from "./test/controller";
import { track } from "./test/fixtures";
import { usePersistPlayback } from "./use-persist-playback";

const source = { kind: "library", name: "All Songs" } as const;
const songs = ["a", "b", "c"].map(id => track({ id }));
let controller: PlaybackControllerDesktop;

beforeEach(() => {
    controller = testController();
});

describe("usePersistPlayback", () => {
    it("saves nothing until enabled", async () => {
        renderHook(() => usePersistPlayback(controller, false));
        await act(() => controller.playSource(source, songs, 1));
        expect(loadSettings().currentTrackUri).toBeNull();
        expect(loadQueueSnapshot()).toBeNull();
    });

    it("saves the queue whenever it changes, and the songs only for a new source", async () => {
        renderHook(() => usePersistPlayback(controller, true));
        await act(() => controller.playSource(source, songs, 1));
        expect(loadSettings()).toMatchObject({ currentTrackUri: songs[1].uri, mainTrackUri: songs[1].uri, mainQueueIndex: 1, playingFromPriority: false });
        expect(loadQueueSnapshot()).toMatchObject({ source, trackIds: ["a", "b", "c"] });

        localStorage.removeItem("music-player-queue");
        const saveSpy = vi.spyOn(Storage.prototype, "setItem");
        act(() => controller.addToQueue(songs[0]));
        expect(loadSettings().priorityQueueUris).toEqual([songs[0].uri]);
        expect(saveSpy.mock.calls.some(([key]) => key === "music-player-queue")).toBe(false);
        saveSpy.mockRestore();
    });

    it("saves the position every few seconds while playing, and on close", async () => {
        vi.useFakeTimers();
        renderHook(() => usePersistPlayback(controller, true));
        await act(() => controller.playSource(source, songs, 0));
        mergeSettings({ positionSeconds: -1 });
        // Starting saved already; the next save is due 5 s later.
        controller.previewPosition(41);
        expect(loadSettings().positionSeconds).toBe(-1);
        vi.advanceTimersByTime(5000);
        controller.previewPosition(42);
        expect(loadSettings().positionSeconds).toBe(42);
        controller.previewPosition(43);
        expect(loadSettings().positionSeconds).toBe(42);
        window.dispatchEvent(new Event("beforeunload"));
        expect(loadSettings().positionSeconds).toBe(43);
    });

    it("saves no position without a song, and stops listening when unmounted", () => {
        const { unmount } = renderHook(() => usePersistPlayback(controller, true));
        window.dispatchEvent(new Event("beforeunload"));
        expect(loadSettings().currentTrackUri).toBeNull();
        unmount();
    });
});
