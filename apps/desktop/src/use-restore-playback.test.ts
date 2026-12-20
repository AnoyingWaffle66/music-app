import type { Track } from "@music/shared-types";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { mergeSettings, saveQueueSnapshot, type UserSettings } from "./settings";
import { useLibraryStore } from "./stores/library-store";
import { testController } from "./test/controller";
import { flush, resetStore, track } from "./test/fixtures";
import { sessionMock } from "./test/session-mock";
import { invokeCalls, onInvoke } from "./test/tauri";
import { restorePlayback, useRestorePlayback } from "./use-restore-playback";
import { PlaybackQueue } from "@music/queue";

vi.mock("./server/server-session", async () => (await import("./test/session-mock")).sessionMock.module);
const loadCollections = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./stores/collections-store", () => ({ loadCollections }));

const songs = ["a", "b", "c", "d"].map(id => track({ id }));
const server = { host: "h", port: 1, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
let controller: PlaybackControllerDesktop;

/** The library refresh returns `library` and indexes it like the real store. */
function library(tracks: Track[] = songs) {
    useLibraryStore.setState({
        refresh: vi.fn(async () => {
            useLibraryStore.setState({ tracks, byId: new Map(tracks.map(t => [t.id, t])) });
            return tracks;
        }),
    });
}

function saved(settings: Partial<UserSettings>) {
    mergeSettings({ musicFolder: "/m", ...settings });
}

const queue = () => controller.queue;
const current = () => queue().getCurrentTrack()?.id;

beforeEach(() => {
    sessionMock.reset();
    resetStore(useLibraryStore);
    controller = testController();
    library();
});

afterEach(() => vi.useRealTimers());

describe("restorePlayback", () => {
    it("restores the playback options and volume, with nothing else to load", async () => {
        mergeSettings({ shuffle: true, looping: false, repeatOne: true, volume: 0.2 });
        await restorePlayback(controller);
        expect(controller.getSnapshot()).toMatchObject({ shuffle: true, volume: 0.2 });
        expect(loadCollections).toHaveBeenCalled();
        expect(sessionMock.module.applyCacheLimit).toHaveBeenCalled();
        expect(useLibraryStore.getState().refresh).not.toHaveBeenCalled();
    });

    it("keeps going when the volume can't be set", async () => {
        // The controller shows the failure itself (setVolume doesn't throw).
        onInvoke("set_volume", () => Promise.reject("no device"));
        saved({});
        await restorePlayback(controller);
        expect(queue().getTracks()).toHaveLength(4);
    });

    it("plays the whole library when no queue was saved, resuming the saved song", async () => {
        saved({ currentTrackUri: songs[2].uri, positionSeconds: 42 });
        await restorePlayback(controller);
        expect(queue().getSource()).toEqual({ kind: "library", name: "All Songs" });
        expect(current()).toBe("c");
        expect(invokeCalls("load_file")).toHaveLength(1);
        expect(invokeCalls("seek_file")).toEqual([{ location: 42 }]);
    });

    it("rebuilds the saved queue, dropping songs that are gone", async () => {
        saveQueueSnapshot({ source: { kind: "playlist", id: "p", name: "Mix" } as never, trackIds: ["b", "gone", "d"] });
        saved({ currentTrackUri: songs[3].uri, mainQueueIndex: 1, priorityQueueUris: [songs[0].uri, "/m/gone.mp3"] });
        await restorePlayback(controller);
        expect(queue().getTracks().map(t => t.id)).toEqual(["b", "d"]);
        expect(current()).toBe("d");
        expect(queue().getPriorityEntries().map(e => e.track.id)).toEqual(["a"]);
    });

    it("uses the saved index to tell duplicates apart, or finds the song by path", async () => {
        saveQueueSnapshot({ source: null, trackIds: ["a", "b", "a"] });
        saved({ currentTrackUri: songs[0].uri, mainQueueIndex: 2 });
        await restorePlayback(controller);
        expect(queue().getCurrentIndex()).toBe(2);

        saved({ currentTrackUri: songs[1].uri, mainQueueIndex: 0 });
        await restorePlayback(controller);
        expect(queue().getCurrentIndex()).toBe(1);
    });

    it("resumes a queued song that was playing, and the main song after it", async () => {
        saveQueueSnapshot({ source: null, trackIds: ["a", "b", "c"] });
        saved({ currentTrackUri: songs[3].uri, mainTrackUri: songs[1].uri, mainQueueIndex: 1, playingFromPriority: true, positionSeconds: 7 });
        await restorePlayback(controller);
        expect(current()).toBe("d");
        expect(queue().isPlayingFromPriority()).toBe(true);
        expect(queue().getMainTrack()?.id).toBe("b");
        expect(invokeCalls("seek_file")).toEqual([{ location: 7 }]);
    });

    it("falls back to the current song when the main one is gone, without its position", async () => {
        saveQueueSnapshot({ source: null, trackIds: ["a", "b"] });
        saved({ currentTrackUri: songs[1].uri, mainTrackUri: "/m/gone.mp3", mainQueueIndex: null, positionSeconds: 9 });
        await restorePlayback(controller);
        expect(current()).toBe("b");

        saved({ currentTrackUri: "/m/gone.mp3", mainTrackUri: null, positionSeconds: 9 });
        await restorePlayback(controller);
        expect(invokeCalls("load_file")).toHaveLength(1);
        expect(invokeCalls("seek_file")).toHaveLength(1);
    });

    it("loads nothing when the saved song isn't found", async () => {
        saved({ currentTrackUri: null });
        await restorePlayback(controller);
        expect(invokeCalls("load_file")).toEqual([]);
        expect(current()).toBe("a");
    });

    it("keeps a saved shuffle order, remapped past removed songs", async () => {
        saveQueueSnapshot({ source: null, trackIds: ["a", "gone", "b", "c"], shuffleOrder: [3, 1, 0, 2] });
        saved({ shuffle: true, currentTrackUri: songs[0].uri, mainQueueIndex: 2 });
        await restorePlayback(controller);
        expect(queue().getShuffleOrder()).toEqual([2, 0, 1]);
        expect(current()).toBe("a");
    });

    it("keeps a saved shuffle recipe, dropping removed songs from it too", async () => {
        const before = new PlaybackQueue();
        before.setMain([songs[0], track({ id: "gone" }), songs[1], songs[2], songs[3]], 0, null);
        before.setShuffle(true, 4321);
        const recipe = before.getShuffleRecipe()!;
        saveQueueSnapshot({ source: null, trackIds: recipe.baseIds, shuffleOrder: before.getShuffleOrder(), shuffleRecipe: recipe });
        saved({ shuffle: true, currentTrackUri: songs[0].uri, mainQueueIndex: 0 });
        await restorePlayback(controller);
        expect(queue().getTracks().map(t => t.id)).toEqual(before.getTracks().map(t => t.id).filter(id => id !== "gone"));
        expect(queue().getShuffleRecipe()).toEqual({ ...recipe, edits: [{ kind: "removeTrack", id: "gone" }] });
        expect(current()).toBe("a");
    });

    it("resumes from the same song in order when shuffle was turned off", async () => {
        saveQueueSnapshot({ source: null, trackIds: ["a", "b", "c"], shuffleOrder: [2, 0, 1] });
        saved({ shuffle: false, currentTrackUri: songs[0].uri, mainQueueIndex: 1 });
        await restorePlayback(controller);
        expect(queue().getCurrentIndex()).toBe(0);
        expect(current()).toBe("a");
    });

    it("leaves an empty library without a source", async () => {
        library([]);
        saved({});
        await restorePlayback(controller);
        expect(queue().getSource()).toBeNull();
    });

    it("logs a library that fails to load", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        useLibraryStore.setState({ refresh: vi.fn(async () => Promise.reject("disk")) });
        saved({});
        await restorePlayback(controller);
        expect(error).toHaveBeenCalledWith("Failed to restore the library: disk");
        error.mockRestore();
    });

    it("connects to the server first, but not for long", async () => {
        vi.useFakeTimers();
        mergeSettings({ server, musicFolder: null });
        sessionMock.module.connectServer.mockImplementationOnce(() => new Promise(() => {}));
        let done = false;
        void restorePlayback(controller).then(() => (done = true));
        await vi.advanceTimersByTimeAsync(3999);
        expect(done).toBe(false);
        expect(sessionMock.module.syncActiveServer).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(done).toBe(true));
        expect(useLibraryStore.getState().refresh).toHaveBeenCalled();
    });
});

describe("useRestorePlayback", () => {
    it("is true once restoring finishes", async () => {
        const { result } = renderHook(() => useRestorePlayback(controller));
        expect(result.current).toBe(false);
        await act(() => flush(20));
        expect(result.current).toBe(true);
    });
});
