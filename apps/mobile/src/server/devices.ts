import { create } from "zustand";
import type { DevicePlayback, PlaybackReport, RemoteCommand } from "@music/api-client";
import type { Track } from "@music/shared-types";
import { livePosition } from "@music/sync";
import { useLibrary } from "../library/library-store";
import type { PlayerController } from "../playback/controller";
import { notify } from "../ui/toast-store";
import { describeServerError, serverClient } from "./session";

/**
 * The other devices paired with the server: what they play, taking it over
 * ("Play here"), remote control, and carrying out their commands here.
 */

interface DevicesState {
    devices: DevicePlayback[];
    loading: boolean;
    error: string | null;
}

export const useDevices = create<DevicesState>(() => ({
    devices: [],
    loading: false,
    error: null,
}));

export async function loadDevices(): Promise<void> {
    useDevices.setState({ loading: true });
    try {
        const devices = await (await serverClient()).devicePlayback();
        useDevices.setState({ devices, loading: false, error: null });
    } catch (error) {
        useDevices.setState({ loading: false, error: describeServerError(error) });
    }
}

/** Unpairs another device: its access to the server ends. */
export async function removeDevice(device: DevicePlayback): Promise<boolean> {
    try {
        await (await serverClient()).removeDevice(device.deviceId);
        useDevices.setState(({ devices }) => ({ devices: devices.filter(d => d.deviceId !== device.deviceId) }));
        notify(`Removed “${device.deviceName}”`);
        return true;
    } catch (error) {
        notify(`Couldn't remove “${device.deviceName}”: ${describeServerError(error)}`);
        return false;
    }
}

export function applyPlaybackEvent(payload: { deviceId: string; deviceName: string; state: PlaybackReport; updatedAt: number }): void {
    useDevices.setState(({ devices }) => {
        if (!devices.some(device => device.deviceId === payload.deviceId)) {
            void loadDevices();
            return {};
        }
        return {
            devices: devices.map(device =>
                device.deviceId === payload.deviceId
                    ? {
                          ...device,
                          deviceName: payload.deviceName,
                          state: payload.state,
                          updatedAt: payload.updatedAt,
                      }
                    : device,
            ),
        };
    });
}

export function applyPresenceEvent(payload: { deviceId: string; online: boolean }): void {
    useDevices.setState(({ devices }) => ({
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

/** Takes over what `device` plays, from where it is now, and pauses it there. */
export async function playHere(player: PlayerController, device: DevicePlayback): Promise<void> {
    const state = device.state;
    if (!state?.trackId) return;

    const { byId } = useLibrary.getState();
    const tracks: Track[] = [];
    let index = 0;

    state.queue.trackIds.forEach((id, position) => {
        const track = byId.get(id);
        if (!track) return;
        if (position === state.queue.index) index = tracks.length;
        tracks.push(track);
    });

    if (!tracks.some(track => track.id === state.trackId)) {
        const track = byId.get(state.trackId);
        if (!track) {
            notify("That song isn't in the library.");
            return;
        }
        tracks.splice(0, tracks.length, track);
        index = 0;
    }

    const position = livePosition(state);
    const source = state.queue.source ?? {
        kind: "library" as const,
        name: device.deviceName,
    };

    if (state.playing && device.online) void sendRemoteCommand(device, { kind: "pause" });

    await player.playSource(source, tracks, index);
    if (position > 1) await player.seek(position);
    notify(`Playing here from “${device.deviceName}”`);
}

/** Carries out commands from other devices with this phone's player. */
export function runRemoteCommand(player: PlayerController, command: RemoteCommand): void {
    const { playing } = player.getSnapshot();
    switch (command.kind) {
        case "play":
            if (!playing) player.play();
            return;
        case "pause":
            if (playing) player.pause();
            return;
        case "toggle":
            player.toggle();
            return;
        case "next":
            void player.next();
            return;
        case "previous":
            void player.previous();
            return;
        case "seek":
            void player.seek(command.position);
            return;
    }
}
