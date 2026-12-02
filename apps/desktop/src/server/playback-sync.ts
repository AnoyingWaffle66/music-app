import { useEffect } from "react";
import { create } from "zustand";
import type { DevicePlayback, PlaybackReport, RemoteCommand } from "@music/api-client";
import type { Track } from "@music/shared-types";
import { PlaybackState } from "../enums/PlaybackState";
import type { PlaybackControllerDesktop } from "../playback-controller";
import { loadSettings } from "../settings";
import { useLibraryStore } from "../stores/library-store";
import { notify } from "../stores/ui-store";
import { describeServerError, serverClient } from "./server-session";

/**
 * Sharing playback with the other devices paired with the server (server
 * mode): this device reports what it plays, records what it listened to,
 * follows what the others play, takes their playback over ("Play here"),
 * and carries out their remote-control commands.
 */

/** Waits for a burst of changes (skipping songs, seeking) to settle. */
const REPORT_DELAY_MS = 800;
/** Reports this often while playing, so others see the position move. */
const HEARTBEAT_MS = 30_000;
/** A listen counts after this long, or half the song if it's shorter. */
const LISTEN_SECONDS = 30;
/** Position jumps bigger than this are seeks, not listening. */
const MAX_TICK_SECONDS = 2;

function serverMode(): boolean {
    const settings = loadSettings();
    return settings.libraryMode === "server" && settings.server !== null;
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
        queue: {
            source: queue.getSource(),
            trackIds: queue.getTracks().map(track => track.id),
            index: queue.getCurrentIndex(),
        },
    };
}

/** Reports playback and records listens while in server mode. */
export function useServerPlaybackSync(controller: PlaybackControllerDesktop): void {
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        let lastKey = "";
        let lastSent = 0;
        let lastPosition = 0;

        // Listening to the current song: how long, and whether it's counted.
        let listenTrack: string | null = null;
        let listened = 0;
        let counted = false;

        const send = () => {
            timer = null;
            if (!serverMode()) return;

            lastSent = Date.now();
            const state = report(controller);

            void serverClient()
                .then(client => client.reportPlayback(state))
                .catch(() => {
                    // Offline: the next change or heartbeat tries again.
                });
        };

        const countListening = (trackId: string | null, playing: boolean, position: number, duration: number) => {
            if (trackId !== listenTrack) {
                listenTrack = trackId;
                listened = 0;
                counted = false;
            } else if (playing) {
                const tick = position - lastPosition;
                if (tick > 0 && tick <= MAX_TICK_SECONDS) listened += tick;
            }

            lastPosition = position;

            const needed = duration > 0 ? Math.min(LISTEN_SECONDS, duration / 2) : LISTEN_SECONDS;

            if (!counted && trackId && listened >= needed && serverMode()) {
                counted = true;
                void serverClient()
                    .then(client => client.recordPlay(trackId))
                    .catch(() => {
                        counted = false;
                    });
            }
        };

        const unsubscribe = controller.subscribe(() => {
            const snapshot = controller.getSnapshot();
            const trackId = controller.queue.getCurrentTrack()?.id ?? null;
            const playing = snapshot.state === PlaybackState.PLAYING;
            const jumped = Math.abs(snapshot.position - lastPosition) > MAX_TICK_SECONDS;

            countListening(trackId, playing, snapshot.position, snapshot.duration);

            // What others should hear about right away; plain progress isn't.
            const key = `${trackId}|${playing}|${snapshot.queueVersion}`;
            const due = key !== lastKey || jumped || (playing && Date.now() - lastSent > HEARTBEAT_MS);
            lastKey = key;

            if (due && !timer) timer = setTimeout(send, REPORT_DELAY_MS);
        });

        return () => {
            unsubscribe();
            if (timer) clearTimeout(timer);
        };
    }, [controller]);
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

/** Where a reported song is now: it keeps moving while playing. */
export function livePosition(state: PlaybackReport, now = Date.now()): number {
    const position = state.playing ? state.position + (now - state.positionAt) / 1000 : state.position;
    return state.duration > 0 ? Math.min(position, state.duration) : position;
}

export async function sendRemoteCommand(device: DevicePlayback, command: RemoteCommand): Promise<void> {
    try {
        await (await serverClient()).sendCommand(device.deviceId, command);
    } catch (error) {
        notify(`Couldn't reach “${device.deviceName}”: ${describeServerError(error)}`);
    }
}

/**
 * "Play here": takes over what `device` plays, from where it is now, and
 * pauses it there.
 */
export async function playHere(controller: PlaybackControllerDesktop, device: DevicePlayback): Promise<void> {
    const state = device.state;
    if (!state?.trackId) return;

    const { byId } = useLibraryStore.getState();
    const tracks: Track[] = [];
    let index = 0;

    state.queue.trackIds.forEach((id, position) => {
        const track = byId.get(id);
        if (!track) return;
        if (position === state.queue.index) index = tracks.length;
        tracks.push(track);
    });

    // A queue we can't rebuild (songs not in this library): just the song.
    if (!tracks.some(track => track.id === state.trackId)) {
        const track = byId.get(state.trackId);
        if (!track) {
            notify("That song isn't in this device's library.");
            return;
        }
        tracks.splice(0, tracks.length, track);
        index = 0;
    }

    const position = livePosition(state);
    const source = state.queue.source ?? { kind: "library" as const, name: device.deviceName };

    if (state.playing && device.online) void sendRemoteCommand(device, { kind: "pause" });

    await controller.playSource(source, tracks, index);
    if (position > 1) await controller.seek(position);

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
