import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "./enums/PlaybackState";
import { PlaybackControllerDesktop } from "./playback-controller";
import { useToastStore } from "./stores/ui-store";
import { flush, track } from "./test/fixtures";
import { invokeCalls, onInvoke } from "./test/tauri";

const source = { kind: "library", name: "All Songs" } as const;
const [a, b, c] = [track({ id: "a", duration: 100 }), track({ id: "b", duration: 200 }), track({ id: "c" })];

let controller: PlaybackControllerDesktop;
let status: { position: number; finished: boolean };

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    status = { position: 0, finished: false };
    onInvoke("play_file", 180);
    onInvoke("load_file", 150);
    onInvoke("pause_file", null);
    onInvoke("resume_file", null);
    onInvoke("seek_file", null);
    onInvoke("set_volume", null);
    onInvoke("release_file", null);
    onInvoke("get_playback_status", () => status);
    controller = new PlaybackControllerDesktop();
});

afterEach(() => {
    vi.restoreAllMocks();
});

const snap = () => controller.getSnapshot();
const playedPaths = () => invokeCalls("play_file").map(args => args!.path);

describe("playing", () => {
    it("plays a source from the chosen track and notifies listeners", async () => {
        const listener = vi.fn();
        const unsubscribe = controller.subscribe(listener);
        await controller.playSource(source, [a, b], 1);
        expect(playedPaths()).toEqual([b.uri]);
        expect(snap()).toMatchObject({ state: PlaybackState.PLAYING, duration: 180, position: 0, status: "Fine" });
        expect(listener).toHaveBeenCalled();
        unsubscribe();
        listener.mockClear();
        await controller.pause();
        expect(listener).not.toHaveBeenCalled();
    });

    it("says so when there's nothing to play", async () => {
        await controller.playSource(source, []);
        expect(snap().status).toBe("Nothing to play");
        await controller.play();
        expect(snap().status).toBe("No track selected");
    });

    it("falls back to the tagged duration when the decoder doesn't know", async () => {
        onInvoke("play_file", null);
        await controller.playSource(source, [a]);
        expect(snap().duration).toBe(100);
        await controller.playSource(source, [c]);
        expect(snap().duration).toBe(0);
    });

    it("shows playback errors", async () => {
        onInvoke("play_file", () => Promise.reject("decoder broke"));
        await controller.playSource(source, [a]);
        expect(snap().status).toBe("Error: decoder broke");
    });

    it("pauses, resumes, seeks and sets the volume", async () => {
        await controller.playSource(source, [a]);
        await controller.pause();
        expect(snap().state).toBe(PlaybackState.PAUSED);
        await controller.resume();
        expect(snap().state).toBe(PlaybackState.PLAYING);
        await controller.seek(42);
        expect(snap().position).toBe(42);
        expect(invokeCalls("seek_file")).toEqual([{ location: 42 }]);
        await controller.setVolume(0.3);
        expect(snap().volume).toBe(0.3);
    });

    it.each(["pause_file", "resume_file", "seek_file", "set_volume"])("reports a failing %s", async command => {
        onInvoke(command, () => Promise.reject("nope"));
        await controller.pause();
        await controller.resume();
        await controller.seek(1);
        await controller.setVolume(1);
        expect(snap().status).toBe("Error: nope");
    });

    it("moves through the queue and stops at the end", async () => {
        controller.setLooping(false);
        await controller.playSource(source, [a, b]);
        expect(await controller.next()).toBe(b);
        expect(await controller.previous()).toBe(a);
        expect(await controller.previous()).toBeNull();
        await controller.next();
        expect(await controller.next()).toBeNull();
        expect(snap().state).toBe(PlaybackState.STOPPED);
    });
});

describe("progress polling", () => {
    it("polls the position while playing", async () => {
        await controller.playSource(source, [a]);
        status.position = 12;
        await vi.advanceTimersByTimeAsync(100);
        expect(snap().position).toBe(12);
        expect(controller.playbackProgress.getPosition()).toBe(12);
        await controller.pause();
        status.position = 50;
        await vi.advanceTimersByTimeAsync(500);
        expect(snap().position).toBe(12);
    });

    it("goes to the next song when one finishes", async () => {
        await controller.playSource(source, [a, b]);
        status.finished = true;
        await vi.advanceTimersByTimeAsync(100);
        expect(playedPaths()).toEqual([a.uri, b.uri]);
    });

    it("starts the song over with repeat one", async () => {
        controller.setRepeatOne(true);
        await controller.playSource(source, [a, b]);
        status.finished = true;
        await vi.advanceTimersByTimeAsync(100);
        expect(playedPaths()).toEqual([a.uri, a.uri]);
    });

    it("doesn't overlap requests, and pauses polling while seeking", async () => {
        let release!: () => void;
        onInvoke("get_playback_status", () => new Promise(r => (release = () => r({ position: 5, finished: false }))));
        await controller.playSource(source, [a]);
        await vi.advanceTimersByTimeAsync(300);
        expect(invokeCalls("get_playback_status")).toHaveLength(1);
        controller.previewPosition(70);
        release();
        await flush();
        expect(snap().position).toBe(70);
    });

    it("reports a failed poll", async () => {
        onInvoke("get_playback_status", () => Promise.reject("lost"));
        await controller.playSource(source, [a]);
        await vi.advanceTimersByTimeAsync(100);
        expect(snap().status).toBe("Error: lost");
    });
});

describe("offline skipping", () => {
    it("skips songs that aren't saved while offline, but not round the whole queue", async () => {
        onInvoke("play_file", (args: { path: string }) =>
            args.path === c.uri ? 10 : Promise.reject("no connection to the server")
        );
        await controller.playSource(source, [a, b, c]);
        expect(playedPaths()).toEqual([a.uri, b.uri, c.uri]);
        expect(snap().state).toBe(PlaybackState.PLAYING);
        expect(useToastStore.getState().toasts[0].message).toContain("isn't saved on this device");
    });

    it("gives up after trying every song", async () => {
        onInvoke("play_file", () => Promise.reject("Couldn't reach the server"));
        await controller.playSource(source, [a, b]);
        expect(snap().status).toContain("Couldn't reach the server");
    });

    it("stops when the queue has nothing after it", async () => {
        controller.setLooping(false);
        onInvoke("play_file", () => Promise.reject("no connection to the server"));
        await controller.playSource(source, [a]);
        expect(snap().status).toContain("no connection");
    });
});

describe("repeat, shuffle and the queue", () => {
    it("cycles repeat: queue → song → off → queue", () => {
        expect(controller.cycleRepeat()).toEqual({ looping: true, repeatOne: true });
        expect(controller.cycleRepeat()).toEqual({ looping: false, repeatOne: false });
        expect(controller.queue.isLooping()).toBe(false);
        expect(controller.cycleRepeat()).toEqual({ looping: true, repeatOne: false });
    });

    it("shuffles the main queue", async () => {
        await controller.playSource(source, [a, b, c]);
        controller.setShuffle(true);
        expect(snap().shuffle).toBe(true);
        expect(controller.queue.getCurrentTrack()).toBe(a);
    });

    it("queues, moves and removes songs", async () => {
        await controller.playSource(source, [a, b, c]);
        controller.addToQueue(b);
        controller.playNext(c);
        const [first, second] = controller.queue.getPriorityEntries();
        expect([first.track, second.track]).toEqual([c, b]);
        controller.moveQueued(first.entryId, 1);
        expect(controller.queue.getPriorityEntries()[1]).toBe(first);
        const version = snap().queueVersion;
        controller.moveQueued("missing", 0);
        controller.removeFromQueue("missing");
        expect(snap().queueVersion).toBe(version);
        controller.removeFromQueue(first.entryId);
        expect(controller.queue.getPriorityEntries()).toHaveLength(1);
        controller.clearQueued();
        expect(controller.queue.getPriorityEntries()).toEqual([]);
        controller.clearQueued();
    });

    it("moves, queues and removes upcoming songs", async () => {
        await controller.playSource(source, [a, b, c]);
        controller.moveUpcoming(1, 0);
        expect(controller.queue.getTracks()).toEqual([a, c, b]);
        controller.moveUpcoming(0, 0);
        controller.queueUpcoming(2, 0);
        expect(controller.queue.getPriorityEntries()[0].track).toBe(b);
        expect(controller.queue.getTracks()).toEqual([a, c]);
        controller.queueUpcoming(9, 0);
        controller.removeUpcoming(1);
        expect(controller.queue.getTracks()).toEqual([a]);
        controller.removeUpcoming(5);
    });

    it("plays a queued entry right away", async () => {
        await controller.playSource(source, [a]);
        const entry = controller.queue.enqueue(b);
        await controller.playPriorityEntry("missing");
        await controller.playPriorityEntry(entry.entryId);
        expect(playedPaths().at(-1)).toBe(b.uri);
    });

    it("selects a track, playing or just loading it", async () => {
        await controller.playSource(source, [a, b]);
        await controller.selectTrack(1);
        expect(playedPaths().at(-1)).toBe(b.uri);
        await controller.selectTrack(0, false);
        expect(invokeCalls("load_file").at(-1)).toEqual({ path: a.uri });
        expect(snap()).toMatchObject({ state: PlaybackState.PAUSED, duration: 150 });
        await controller.selectTrack(9);
    });

    it("loads the current track paused, and reports failures", async () => {
        await controller.loadCurrentTrack();
        expect(invokeCalls("load_file")).toEqual([]);
        controller.queue.setMain([a], 0, source);
        onInvoke("load_file", () => Promise.reject("gone"));
        await controller.loadCurrentTrack();
        expect(snap().status).toBe("Error: gone");
    });
});

describe("replaceTrackFile", () => {
    const fresh = { ...a, uri: "/music/a-new.mp3" };

    it("just runs the operation when the song isn't loaded", async () => {
        await controller.playSource(source, [b, a]);
        const result = await controller.replaceTrackFile("a", async () => ({ track: fresh }));
        expect(result.track).toBe(fresh);
        expect(controller.queue.getTracks()[1]).toBe(fresh);
        expect(invokeCalls("release_file")).toEqual([]);
    });

    it("releases a playing song's file and reloads it at the same place", async () => {
        await controller.playSource(source, [a]);
        status.position = 40;
        await vi.advanceTimersByTimeAsync(100);
        await controller.replaceTrackFile("a", async () => ({ track: fresh }));
        expect(invokeCalls("release_file")).toHaveLength(1);
        expect(invokeCalls("load_file")).toEqual([{ path: fresh.uri }]);
        expect(invokeCalls("seek_file")).toEqual([{ location: 40 }]);
        expect(invokeCalls("resume_file")).toHaveLength(1);
        expect(snap()).toMatchObject({ state: PlaybackState.PLAYING, position: 40 });
    });

    it("keeps a paused song paused and clamps the position to the new length", async () => {
        await controller.playSource(source, [a]);
        await controller.seek(500);
        await controller.pause();
        onInvoke("load_file", 100);
        await controller.replaceTrackFile("a", async () => ({ track: fresh }));
        expect(invokeCalls("seek_file").at(-1)).toEqual({ location: 99 });
        expect(invokeCalls("resume_file")).toEqual([]);
        expect(snap().state).toBe(PlaybackState.PAUSED);
    });

    it("reloads the old file and rethrows when the operation fails", async () => {
        await controller.playSource(source, [a]);
        await expect(controller.replaceTrackFile("a", () => Promise.reject(new Error("tag write failed")))).rejects.toThrow("tag write failed");
        expect(invokeCalls("load_file")).toEqual([{ path: a.uri }]);
    });

    it("doesn't reload when the user moved on meanwhile", async () => {
        await controller.playSource(source, [a, b]);
        await controller.replaceTrackFile("a", async () => {
            controller.queue.next();
            return { track: fresh };
        });
        expect(invokeCalls("load_file")).toEqual([]);
    });

    it("reports a failed reload", async () => {
        await controller.playSource(source, [a]);
        onInvoke("load_file", () => Promise.reject("unreadable"));
        await controller.replaceTrackFile("a", async () => ({ track: fresh }));
        expect(snap()).toMatchObject({ state: PlaybackState.PAUSED, status: "Error: unreadable" });
    });

    it("runs a nested replace without releasing again", async () => {
        await controller.playSource(source, [a]);
        await controller.replaceTrackFile("a", async () => {
            await controller.replaceTrackFile("a", async () => ({ track: a }));
            return { track: fresh };
        });
        expect(invokeCalls("release_file")).toHaveLength(1);
    });
});

describe("removeTrackFile", () => {
    it("removes queued copies when the song isn't loaded", async () => {
        await controller.playSource(source, [a, b]);
        await expect(controller.removeTrackFile("b", async () => "done")).resolves.toBe("done");
        expect(controller.queue.getTracks()).toEqual([a]);
        expect(invokeCalls("release_file")).toEqual([]);
    });

    it("plays the next song after deleting the playing one", async () => {
        await controller.playSource(source, [a, b]);
        await controller.removeTrackFile("a", async () => null);
        expect(invokeCalls("release_file")).toHaveLength(1);
        expect(playedPaths().at(-1)).toBe(b.uri);
        expect(controller.queue.getTracks()).toEqual([b]);
    });

    it("loads the next song paused after deleting a paused one", async () => {
        await controller.playSource(source, [a, b]);
        await controller.pause();
        await controller.removeTrackFile("a", async () => null);
        expect(invokeCalls("load_file")).toEqual([{ path: b.uri }]);
        expect(snap().state).toBe(PlaybackState.PAUSED);
    });

    it("stops when nothing is left", async () => {
        await controller.playSource(source, [a]);
        await controller.removeTrackFile("a", async () => null);
        expect(snap()).toMatchObject({ state: PlaybackState.STOPPED, position: 0, duration: 0 });
    });

    it("stops on the next song's length when the stopped song is deleted", async () => {
        controller.queue.setMain([a, b], 0, source);
        await controller.removeTrackFile("a", async () => null);
        expect(snap()).toMatchObject({ state: PlaybackState.STOPPED, duration: 200 });
    });

    it("puts the song back when deleting fails", async () => {
        await controller.playSource(source, [a]);
        await expect(controller.removeTrackFile("a", () => Promise.reject(new Error("locked")))).rejects.toThrow("locked");
        expect(invokeCalls("load_file")).toEqual([{ path: a.uri }]);
        expect(controller.queue.getTracks()).toEqual([a]);
    });

    it("doesn't reload a stopped song after a failed delete", async () => {
        controller.queue.setMain([a], 0, source);
        await expect(controller.removeTrackFile("a", () => Promise.reject(new Error("locked")))).rejects.toThrow();
        expect(invokeCalls("load_file")).toEqual([]);
    });

    it("only removes queued copies when the user moved on meanwhile", async () => {
        await controller.playSource(source, [a, b, c]);
        await controller.removeTrackFile("a", async () => {
            controller.queue.next();
            return null;
        });
        expect(controller.queue.getCurrentTrack()).toBe(b);
        expect(playedPaths()).toEqual([a.uri]);
    });

    it("runs inside a replace without releasing again", async () => {
        await controller.playSource(source, [a, b]);
        await controller.replaceTrackFile("a", async () => {
            await controller.removeTrackFile("a", async () => null);
            return { track: a };
        });
        expect(invokeCalls("release_file")).toHaveLength(1);
    });
});
