import type { DevicePlayback, PlaybackReport } from "@music/api-client";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../enums/PlaybackState";
import { PlaybackControllerDesktop } from "../playback-controller";
import { mergeSettings } from "../settings";
import { useLibraryStore } from "../stores/library-store";
import { useToastStore } from "../stores/ui-store";
import { flush, resetStore, track } from "../test/fixtures";
import { invokeCalls, onInvoke } from "../test/tauri";
import {
    applyCommandEvent,
    applyPlaybackEvent,
    applyPresenceEvent,
    handleRemoteCommands,
    loadDevices,
    playHere,
    sendRemoteCommand,
    setRemoteCommandHandler,
    useDevicesStore,
    useServerPlaybackSync,
} from "./playback-sync";

const client = { devicePlayback: vi.fn(), sendCommand: vi.fn(), reportPlayback: vi.fn(), recordPlay: vi.fn() };
vi.mock("./server-session", () => ({
    serverClient: async () => client,
    describeServerError: (error: unknown) => `described ${error}`,
}));

const [a, b, c] = [track({ id: "a" }), track({ id: "b" }), track({ id: "c" })];
const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

function device(fields: Partial<DevicePlayback> = {}, state: Partial<PlaybackReport> | null = {}): DevicePlayback {
    return {
        deviceId: "phone",
        deviceName: "Phone",
        current: false,
        online: true,
        updatedAt: 1,
        state:
            state === null
                ? null
                : {
                      trackId: "b",
                      playing: true,
                      position: 30,
                      positionAt: Date.now(),
                      duration: 200,
                      queue: { source: { kind: "playlist", id: "p", name: "Mix" }, trackIds: ["a", "b", "c"], index: 1 },
                      ...state,
                  },
        ...fields,
    };
}

let controller: PlaybackControllerDesktop;

beforeEach(() => {
    resetStore(useDevicesStore);
    resetStore(useLibraryStore);
    useLibraryStore.setState({ byId: new Map([a, b, c].map(t => [t.id, t])) });
    Object.values(client).forEach(fn => fn.mockReset().mockResolvedValue(undefined));
    onInvoke("play_file", 200);
    onInvoke("seek_file", null);
    onInvoke("pause_file", null);
    onInvoke("resume_file", null);
    controller = new PlaybackControllerDesktop();
    mergeSettings({ server });
});

afterEach(() => {
    mergeSettings({ server: null });
    vi.useRealTimers();
});

describe("reporting", () => {
    it("reports this device's playback while in server mode", async () => {
        vi.useFakeTimers();
        const { unmount } = renderHook(() => useServerPlaybackSync(controller));
        await controller.playSource({ kind: "library", name: "All" }, [a, b], 1);
        await vi.advanceTimersByTimeAsync(800);
        expect(client.reportPlayback).toHaveBeenCalledWith(
            expect.objectContaining({
                trackId: "b",
                playing: true,
                duration: 200,
                queue: {
                    source: { kind: "library", name: "All" },
                    trackIds: ["a", "b"],
                    index: 1,
                    // The whole queue, so another device can take it over.
                    fromPriority: false,
                    priorityIds: [],
                    shuffled: false,
                    shuffle: null,
                },
            })
        );
        unmount();
    });

    it("reports nothing playing", async () => {
        vi.useFakeTimers();
        renderHook(() => useServerPlaybackSync(controller));
        await controller.setVolume(0.5).catch(() => {});
        onInvoke("set_volume", null);
        await controller.setVolume(0.5);
        await vi.advanceTimersByTimeAsync(800);
        expect(client.reportPlayback).toHaveBeenCalledWith(expect.objectContaining({ trackId: null, playing: false }));
    });
});

describe("devices", () => {
    it("loads the devices and their playback", async () => {
        client.devicePlayback.mockResolvedValue([device()]);
        const loading = loadDevices();
        expect(useDevicesStore.getState().loading).toBe(true);
        await loading;
        expect(useDevicesStore.getState()).toMatchObject({ loading: false, error: null, devices: [{ deviceId: "phone" }] });
    });

    it("reports a failure", async () => {
        client.devicePlayback.mockRejectedValue("down");
        await loadDevices();
        expect(useDevicesStore.getState()).toMatchObject({ loading: false, error: "described down" });
    });

    it("applies playback and presence events to known devices", () => {
        useDevicesStore.setState({ devices: [device(), device({ deviceId: "tv", deviceName: "TV" })] });
        const state = device().state!;
        applyPlaybackEvent({ deviceId: "phone", deviceName: "My Phone", state: { ...state, trackId: "c" }, updatedAt: 9 });
        applyPlaybackEvent({ deviceId: "unknown", deviceName: "?", state, updatedAt: 9 });
        applyPresenceEvent({ deviceId: "tv", online: false });
        const [phone, tv] = useDevicesStore.getState().devices;
        expect(phone).toMatchObject({ deviceName: "My Phone", updatedAt: 9, state: { trackId: "c" } });
        expect(tv.online).toBe(false);
        expect(useDevicesStore.getState().devices).toHaveLength(2);
    });

    it("sends remote commands, saying so when a device can't be reached", async () => {
        await sendRemoteCommand(device(), { kind: "next" });
        expect(client.sendCommand).toHaveBeenCalledWith("phone", { kind: "next" });
        client.sendCommand.mockRejectedValue("offline");
        await sendRemoteCommand(device(), { kind: "next" });
        expect(useToastStore.getState().toasts[0].message).toBe("Couldn't reach “Phone”: described offline");
    });
});

describe("playHere", () => {
    it("takes over the other device's queue from where it is, and pauses it", async () => {
        await playHere(controller, device({}, { positionAt: Date.now() - 10_000 }));
        expect(controller.queue.getTracks()).toEqual([a, b, c]);
        expect(controller.queue.getCurrentTrack()).toBe(b);
        expect(controller.queue.getSource()).toEqual({ kind: "playlist", id: "p", name: "Mix" });
        const seek = invokeCalls("seek_file")[0]!.location as number;
        expect(seek).toBeGreaterThanOrEqual(40);
        await flush();
        expect(client.sendCommand).toHaveBeenCalledWith("phone", { kind: "pause" });
        expect(useToastStore.getState().toasts[0].message).toBe("Playing here from “Phone”");
    });

    it("doesn't pause a paused or offline device, or seek near the start", async () => {
        await playHere(controller, device({}, { playing: false, position: 0.5 }));
        await playHere(controller, device({ online: false }, { position: 0 }));
        expect(client.sendCommand).not.toHaveBeenCalled();
        expect(invokeCalls("seek_file")).toEqual([]);
    });

    it("skips songs this library lacks, keeping the right position", async () => {
        await playHere(controller, device({}, { trackId: "c", queue: { source: null, trackIds: ["x", "a", "y", "c"], index: 3 } }));
        expect(controller.queue.getTracks()).toEqual([a, c]);
        expect(controller.queue.getCurrentTrack()).toBe(c);
        expect(controller.queue.getSource()).toEqual({ kind: "library", name: "Phone" });
    });

    it("plays the song as a queued one when an older app's queue doesn't have it", async () => {
        // An older app doesn't say whether the song is from its main queue: not
        // at its place there, it's taken as a queued song.
        await playHere(controller, device({}, { trackId: "a", queue: { source: null, trackIds: ["x"], index: 0 } }));
        expect(controller.queue.getCurrentTrack()).toBe(a);
        expect(controller.queue.getTracks()).toEqual([]);
        expect(invokeCalls("play_file")).toEqual([{ path: a.uri }]);
    });

    it("plays just the song when it's at its place but this library's copy of the queue differs", async () => {
        await playHere(controller, device({}, { trackId: "a", queue: { source: null, trackIds: ["x"], index: 0, fromPriority: false } as never }));
        expect(controller.queue.getTracks()).toEqual([a]);
    });

    it("says so when the song isn't in this library", async () => {
        await playHere(controller, device({}, { trackId: "zzz", queue: { source: null, trackIds: [], index: 0 } }));
        expect(useToastStore.getState().toasts[0].message).toBe("That song isn't in this device's library.");
        expect(invokeCalls("play_file")).toEqual([]);
    });

    it("does nothing for a device that plays nothing", async () => {
        await playHere(controller, device({}, null));
        await playHere(controller, device({}, { trackId: null }));
        expect(invokeCalls("play_file")).toEqual([]);
    });
});

describe("remote commands", () => {
    it("only runs commands meant for this device", () => {
        const handler = vi.fn();
        const stop = setRemoteCommandHandler(handler);
        applyCommandEvent({ target: "other", command: { kind: "play" } }, "me");
        applyCommandEvent({ target: "me", command: { kind: "play" } }, "me");
        expect(handler).toHaveBeenCalledTimes(1);
        stop();
        applyCommandEvent({ target: "me", command: { kind: "play" } }, "me");
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it("keeps a newer handler when an older one is cleaned up", () => {
        const first = vi.fn();
        const second = vi.fn();
        const stopFirst = setRemoteCommandHandler(first);
        setRemoteCommandHandler(second);
        stopFirst();
        applyCommandEvent({ target: "me", command: { kind: "toggle" } }, "me");
        expect(second).toHaveBeenCalled();
    });

    it("carries out commands with the player", async () => {
        const toggle = vi.fn();
        const stop = handleRemoteCommands(controller, toggle);
        const run = (command: Parameters<typeof applyCommandEvent>[0]["command"]) => applyCommandEvent({ target: "me", command }, "me");

        run({ kind: "play" }); // stopped → toggles
        expect(toggle).toHaveBeenCalledTimes(1);
        run({ kind: "pause" }); // not playing → nothing
        expect(toggle).toHaveBeenCalledTimes(1);

        await controller.playSource({ kind: "library", name: "x" }, [a, b]);
        expect(controller.getSnapshot().state).toBe(PlaybackState.PLAYING);
        run({ kind: "play" }); // already playing → nothing
        run({ kind: "pause" });
        run({ kind: "toggle" });
        expect(toggle).toHaveBeenCalledTimes(3);

        run({ kind: "next" });
        await flush();
        expect(controller.queue.getCurrentTrack()).toBe(b);
        run({ kind: "previous" });
        await flush();
        expect(controller.queue.getCurrentTrack()).toBe(a);
        run({ kind: "seek", position: 12 });
        await flush();
        expect(invokeCalls("seek_file")).toEqual([{ location: 12 }]);
        stop();
    });
});
