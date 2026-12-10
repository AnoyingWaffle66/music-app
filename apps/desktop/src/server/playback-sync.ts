import { useEffect } from "react";
import { create } from "zustand";
import type { DevicePlayback, PlaybackReport, RemoteCommand } from "@music/api-client";
import { rebuildReportedQueue, reportQueue } from "@music/queue";
import { livePosition, reportPlayback } from "@music/sync";
import { PlaybackState } from "../enums/PlaybackState";
import type { PlaybackControllerDesktop } from "../playback-controller";
import { hasServer, mergeSettings } from "../settings";
import { useLibraryStore } from "../stores/library-store";
import { notify } from "../stores/ui-store";
import { describeServerError, serverClient } from "./server-session";

/**
 * Sharing playback with the other devices paired with the server (server
 * mode): this device reports what it plays, records what it listened to,
 * follows what the others play, takes their playback over ("Play here"),
 * and carries out their remote-control commands.
 */

function serverMode(): boolean {
    return hasServer();
}

function report(controller: PlaybackControllerDesktop): PlaybackReport {
    const snapshot = controller.getSnapshot();
    const queue = controller.queue;

    return {
        trackId: queue.getCurrentTrack()?.id ?? null,
        playing: snapshot.state === PlaybackState.PLAYING,
        position: snapshot.position,
        positionAt: Date.now(),
        duration: snapshot.duration,
        queue: reportQueue(queue),
    };
}

/** Reports playback and records listens while in server mode. */
export function useServerPlaybackSync(controller: PlaybackControllerDesktop): void {
    useEffect(
        () =>
            reportPlayback(
                {
                    subscribe: listener => controller.subscribe(listener),
                    report: () => report(controller),
                    status: () => {
                        const snapshot = controller.getSnapshot();
                        return {
                            trackId: controller.queue.getCurrentTrack()?.id ?? null,
                            playing: snapshot.state === PlaybackState.PLAYING,
                            position: snapshot.position,
                            duration: snapshot.duration,
                        };
                    },
                    queueVersion: () => controller.getSnapshot().queueVersion,
                },
                { enabled: serverMode, client: serverClient }
            ),
        [controller]
    );
}

// ---------- Other devices ----------

interface DevicesState {
    devices: DevicePlayback[];
    loading: boolean;
    error: string | null;
}

export const useDevicesStore = create<DevicesState>(() => ({ devices: [], loading: false, error: null }));

export async function loadDevices(): Promise<void> {
    useDevicesStore.setState({ loading: true });

    try {
        const devices = await (await serverClient()).devicePlayback();
        useDevicesStore.setState({ devices, loading: false, error: null });
    } catch (error) {
        useDevicesStore.setState({ loading: false, error: describeServerError(error) });
    }
}

/** A `playback` event: what a device plays now. */
export function applyPlaybackEvent(payload: {
    deviceId: string;
    deviceName: string;
    state: PlaybackReport;
    updatedAt: number;
}): void {
    useDevicesStore.setState(({ devices }) => {
        const known = devices.some(device => device.deviceId === payload.deviceId);

        if (!known) return {};

        return {
            devices: devices.map(device =>
                device.deviceId === payload.deviceId
                    ? { ...device, deviceName: payload.deviceName, state: payload.state, updatedAt: payload.updatedAt }
                    : device
            ),
        };
    });
}

/** A `presence` event: a device connected or left. */
export function applyPresenceEvent(payload: { deviceId: string; online: boolean }): void {
    useDevicesStore.setState(({ devices }) => ({
        devices: devices.map(device => (device.deviceId === payload.deviceId ? { ...device, online: payload.online } : device)),
    }));
}

export { livePosition };

export async function sendRemoteCommand(device: DevicePlayback, command: RemoteCommand): Promise<void> {
    try {
        await (await serverClient()).sendCommand(device.deviceId, command);
    } catch (error) {
        notify(`Couldn't reach “${device.deviceName}”: ${describeServerError(error)}`);
    }
}

/**
 * "Play here": takes over what `device` plays, from where it is now, with its
 * whole queue (queued songs, order and shuffle), and pauses it there.
 */
export async function playHere(controller: PlaybackControllerDesktop, device: DevicePlayback): Promise<void> {
    const state = device.state;
    if (!state?.trackId) return;

    const { byId } = useLibraryStore.getState();
    const rebuilt = rebuildReportedQueue(state.queue, state.trackId, byId, controller.getSnapshot().shuffle);

    if (!rebuilt) {
        notify("That song isn't in this device's library.");
        return;
    }

    if (rebuilt.tracks.length > 0 && !rebuilt.source) {
        rebuilt.source = { kind: "library", name: device.deviceName };
    }

    const position = livePosition(state);

    if (state.playing && device.online) void sendRemoteCommand(device, { kind: "pause" });

    mergeSettings({ shuffle: rebuilt.shuffleEnabled });
    await controller.takeOver(rebuilt, position);

    notify(`Playing here from “${device.deviceName}”`);
}

// ---------- Remote control ----------

let commandHandler: ((command: RemoteCommand) => void) | null = null;

/** Sets what this device does with commands from others. Returns a cleanup. */
export function setRemoteCommandHandler(handler: (command: RemoteCommand) => void): () => void {
    commandHandler = handler;
    return () => {
        if (commandHandler === handler) commandHandler = null;
    };
}

/** A `command` event: carried out only by the device it's for. */
export function applyCommandEvent(payload: { target: string; command: RemoteCommand }, myDeviceId: string | null): void {
    if (payload.target === myDeviceId) commandHandler?.(payload.command);
}

/** Carries out remote commands with this device's player. */
export function handleRemoteCommands(controller: PlaybackControllerDesktop, toggle: () => void): () => void {
    return setRemoteCommandHandler(command => {
        const { state } = controller.getSnapshot();

        switch (command.kind) {
            case "play":
                if (state !== PlaybackState.PLAYING) toggle();
                return;
            case "pause":
                if (state === PlaybackState.PLAYING) toggle();
                return;
            case "toggle":
                toggle();
                return;
            case "next":
                void controller.next();
                return;
            case "previous":
                void controller.previous();
                return;
            case "seek":
                void controller.seek(command.position);
                return;
        }
    });
}
