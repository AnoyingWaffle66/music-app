import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "./enums/PlaybackState";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { loadSettings, mergeSettings } from "./settings";
import { testController } from "./test/controller";
import { track } from "./test/fixtures";
import { invokeCalls } from "./test/tauri";
import { usePlayerActions } from "./use-player-actions";

const source = { kind: "library", name: "All Songs" } as const;
const songs = ["a", "b", "c"].map(id => track({ id }));

let controller: PlaybackControllerDesktop;
let actions: ReturnType<typeof usePlayerActions>;

beforeEach(() => {
    // Settings are cached in memory across tests.
    mergeSettings({ shuffle: false, looping: false, repeatOne: false, currentTrackUri: null });
    controller = testController();
    actions = renderHook(() => usePlayerActions(controller)).result.current;
});

describe("usePlayerActions", () => {
    it("stays the same object across renders", () => {
        const { result, rerender } = renderHook(() => usePlayerActions(controller));
        const first = result.current;
        rerender();
        expect(result.current).toBe(first);
    });

    it("plays a source and saves where it starts", async () => {
        await actions.library.playTracks(source, songs, 1);
        expect(controller.getSnapshot().state).toBe(PlaybackState.PLAYING);
        expect(loadSettings()).toMatchObject({ currentTrackUri: songs[1].uri, positionSeconds: 0 });
    });

    it("toggles playback, saving the position on pause", async () => {
        actions.player.togglePlayback();
        await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("No track selected"));
        await actions.library.playTracks(source, songs, 0);
        actions.player.togglePlayback();
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED));
        expect(loadSettings().currentTrackUri).toBe(songs[0].uri);
        actions.queue.togglePlayback();
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PLAYING));
    });

    it("saves the repeat, shuffle and volume choices", async () => {
        actions.player.cycleRepeat();
        expect(loadSettings().looping).toBe(true);
        actions.player.toggleShuffle();
        expect(loadSettings().shuffle).toBe(true);
        expect(controller.getSnapshot().shuffle).toBe(true);
        actions.player.setVolume(0.3);
        expect(loadSettings().volume).toBe(0.3);
        expect(invokeCalls("set_volume").at(-1)).toEqual({ volume: 0.3 });
    });

    it("skips between songs", async () => {
        await actions.library.playTracks(source, songs, 0);
        actions.player.next();
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("b"));
        actions.player.previous();
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("a"));
    });

    it("edits the queue", async () => {
        await actions.library.playTracks(source, songs, 0);
        actions.queue.addToQueue(songs[2]);
        actions.library.playNext(songs[1]);
        const [first, second] = controller.queue.getPriorityEntries();
        expect([first.track.id, second.track.id]).toEqual(["b", "c"]);
        actions.queue.moveQueued(second.entryId, 0);
        expect(controller.queue.getPriorityEntries()[0].track.id).toBe("c");
        actions.queue.removeFromQueue(second.entryId);
        actions.queue.clearQueued();
        expect(controller.queue.getPriorityEntries()).toEqual([]);

        actions.queue.queueUpcoming(2, 0);
        expect(controller.queue.getPriorityEntries().map(e => e.track.id)).toEqual(["c"]);
        await actions.queue.playPriority(controller.queue.getPriorityEntries()[0].entryId);
        expect(loadSettings().currentTrackUri).toBe(songs[2].uri);
        await actions.queue.playMain(1);
        expect(loadSettings().currentTrackUri).toBe(songs[1].uri);
        actions.queue.moveUpcoming(0, 0);
        actions.queue.removeUpcoming(2);
    });

    it("plays shuffled from a random song, ignoring an empty list", async () => {
        vi.spyOn(Math, "random").mockReturnValue(0.99);
        await actions.library.playShuffled(source, []);
        expect(loadSettings().shuffle).toBe(false);
        await actions.library.playShuffled(source, songs);
        expect(loadSettings().shuffle).toBe(true);
        expect(controller.getSnapshot().state).toBe(PlaybackState.PLAYING);
        vi.restoreAllMocks();
    });
});
