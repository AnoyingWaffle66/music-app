import type { DevicePlayback, PlaybackReport } from "@music/api-client";
import type { Track } from "@music/shared-types";

const mockClient = {
    devicePlayback: jest.fn(async (): Promise<DevicePlayback[]> => []),
    removeDevice: jest.fn(async (_id: string) => {}),
    sendCommand: jest.fn(async (_id: string, _command: unknown) => {}),
};
jest.mock("./session", () => ({
    serverClient: jest.fn(async () => mockClient),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));
const mockById = new Map<string, Track>();
jest.mock("../library/library-store", () => ({ useLibrary: { getState: () => ({ byId: mockById }) } }));

import { serverClient } from "./session";
import * as devices from "./devices";

const song = (id: string): Track => ({ id, title: id, sourceId: "s", uri: `/m/${id}` });
const report = (change: Partial<PlaybackReport> = {}): PlaybackReport => ({
    trackId: "b",
    playing: false,
    position: 30,
    positionAt: 1_000,
    duration: 200,
    queue: { source: { kind: "playlist", id: "p", name: "Mix" } as never, trackIds: ["a", "b", "c"], index: 1 },
    ...change,
});
const device = (id: string, change: Partial<DevicePlayback> = {}): DevicePlayback => ({
    deviceId: id,
    deviceName: `Device ${id}`,
    current: false,
    online: true,
    state: report(),
    updatedAt: 1,
    ...change,
});
const list = () => devices.useDevices.getState().devices;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function fakePlayer(playing = false) {
    return {
        getSnapshot: () => ({ playing, shuffle: false }),
        play: jest.fn(),
        pause: jest.fn(),
        toggle: jest.fn(),
        next: jest.fn(async () => {}),
        previous: jest.fn(async () => {}),
        seek: jest.fn(async (_s: number) => {}),
        takeOver: jest.fn(async (_rebuilt: { tracks: Track[]; mainIndex: number; source: unknown; current: Track | null; shuffleEnabled: boolean }, _position: number) => {}),
    };
}

beforeEach(() => {
    devices.useDevices.setState({ devices: [], loading: false, error: null });
    mockNotify.mockClear();
    mockById.clear();
    ["a", "b", "c"].forEach(id => mockById.set(id, song(id)));
    Object.values(mockClient).forEach(fn => fn.mockReset());
    mockClient.devicePlayback.mockResolvedValue([]);
    jest.spyOn(Date, "now").mockReturnValue(1_000);
});
afterEach(() => jest.restoreAllMocks());

describe("the device list", () => {
    it("loads, showing loading meanwhile", async () => {
        mockClient.devicePlayback.mockResolvedValue([device("x")]);
        devices.useDevices.setState({ error: "old" });
        const loading = devices.loadDevices();
        expect(devices.useDevices.getState().loading).toBe(true);
        await loading;
        expect(devices.useDevices.getState()).toEqual({ devices: [device("x")], loading: false, error: null });
    });

    it("keeps the last list when loading fails", async () => {
        devices.useDevices.setState({ devices: [device("x")] });
        mockClient.devicePlayback.mockRejectedValue(new Error("offline"));
        await devices.loadDevices();
        expect(devices.useDevices.getState()).toEqual({ devices: [device("x")], loading: false, error: "offline" });
    });

    it("removes a device", async () => {
        devices.useDevices.setState({ devices: [device("x"), device("y")] });
        await expect(devices.removeDevice(device("x"))).resolves.toBe(true);
        expect(mockClient.removeDevice).toHaveBeenCalledWith("x");
        expect(list().map(d => d.deviceId)).toEqual(["y"]);
        expect(mockNotify).toHaveBeenCalledWith("Removed “Device x”");
    });

    it("keeps a device it couldn't remove", async () => {
        devices.useDevices.setState({ devices: [device("x")] });
        mockClient.removeDevice.mockRejectedValue(new Error("offline"));
        await expect(devices.removeDevice(device("x"))).resolves.toBe(false);
        expect(list()).toHaveLength(1);
        expect(mockNotify).toHaveBeenCalledWith("Couldn't remove “Device x”: offline");
    });

    it("updates what a device plays", () => {
        devices.useDevices.setState({ devices: [device("x"), device("y")] });
        const state = report({ trackId: "c" });
        devices.applyPlaybackEvent({ deviceId: "x", deviceName: "Renamed", state, updatedAt: 5 });
        expect(list()[0]).toEqual({ ...device("x"), deviceName: "Renamed", state, updatedAt: 5 });
        expect(list()[1]).toEqual(device("y"));
    });

    it("reloads the list for a device it doesn't know", async () => {
        devices.useDevices.setState({ devices: [device("x")] });
        mockClient.devicePlayback.mockResolvedValue([device("x"), device("new")]);
        devices.applyPlaybackEvent({ deviceId: "new", deviceName: "New", state: report(), updatedAt: 5 });
        await flush();
        expect(list().map(d => d.deviceId)).toEqual(["x", "new"]);
    });

    it("marks devices online and offline", () => {
        devices.useDevices.setState({ devices: [device("x"), device("y")] });
        devices.applyPresenceEvent({ deviceId: "y", online: false });
        expect(list().map(d => d.online)).toEqual([true, false]);
    });
});

describe("remote control", () => {
    it("sends commands, and says when a device can't be reached", async () => {
        await devices.sendRemoteCommand(device("x"), { kind: "next" });
        expect(mockClient.sendCommand).toHaveBeenCalledWith("x", { kind: "next" });
        mockClient.sendCommand.mockRejectedValue(new Error("gone"));
        await devices.sendRemoteCommand(device("x"), { kind: "next" });
        expect(mockNotify).toHaveBeenCalledWith("Couldn't reach “Device x”: gone");
        (serverClient as jest.Mock).mockRejectedValueOnce(new Error("Not connected"));
        await devices.sendRemoteCommand(device("x"), { kind: "pause" });
        expect(mockNotify).toHaveBeenLastCalledWith("Couldn't reach “Device x”: Not connected");
    });

    it("carries out commands from other devices", () => {
        const idle = fakePlayer(false);
        const playing = fakePlayer(true);
        devices.runRemoteCommand(idle as never, { kind: "play" });
        devices.runRemoteCommand(playing as never, { kind: "play" });
        expect(idle.play).toHaveBeenCalledTimes(1);
        expect(playing.play).not.toHaveBeenCalled();

        devices.runRemoteCommand(idle as never, { kind: "pause" });
        devices.runRemoteCommand(playing as never, { kind: "pause" });
        expect(idle.pause).not.toHaveBeenCalled();
        expect(playing.pause).toHaveBeenCalledTimes(1);

        devices.runRemoteCommand(idle as never, { kind: "toggle" });
        devices.runRemoteCommand(idle as never, { kind: "next" });
        devices.runRemoteCommand(idle as never, { kind: "previous" });
        devices.runRemoteCommand(idle as never, { kind: "seek", position: 42 });
        expect(idle.toggle).toHaveBeenCalled();
        expect(idle.next).toHaveBeenCalled();
        expect(idle.previous).toHaveBeenCalled();
        expect(idle.seek).toHaveBeenCalledWith(42);
    });
});

describe("play here", () => {
    const takenOver = (player: ReturnType<typeof fakePlayer>) => player.takeOver.mock.calls[0];

    it("takes over the queue from where it is, pausing the other device", async () => {
        const player = fakePlayer();
        const playing = device("x", { state: report({ playing: true, positionAt: 0 }) });
        await devices.playHere(player as never, playing);
        expect(mockClient.sendCommand).toHaveBeenCalledWith("x", { kind: "pause" });
        const [rebuilt, position] = takenOver(player);
        expect(rebuilt).toMatchObject({
            tracks: [song("a"), song("b"), song("c")],
            mainIndex: 1,
            source: { kind: "playlist", id: "p", name: "Mix" },
            shuffleEnabled: false,
        });
        // 30 s, plus the second since it was read.
        expect(position).toBe(31);
        expect(mockNotify).toHaveBeenCalledWith("Playing here from “Device x”");
    });

    it("doesn't pause a device that's offline or paused", async () => {
        const player = fakePlayer();
        await devices.playHere(player as never, device("x", { online: false, state: report({ playing: true }) }));
        await devices.playHere(player as never, device("y", { state: report({ playing: false }) }));
        expect(mockClient.sendCommand).not.toHaveBeenCalled();
        expect(player.takeOver).toHaveBeenCalledTimes(2);
    });

    it("skips songs not in the library, keeping its place, and names a queue without a source after the device", async () => {
        mockById.delete("a");
        const player = fakePlayer();
        await devices.playHere(player as never, device("x", { state: report({ queue: { source: null, trackIds: ["a", "b", "c"], index: 1 } }) }));
        expect(takenOver(player)[0]).toMatchObject({
            tracks: [song("b"), song("c")],
            mainIndex: 0,
            source: { kind: "library", name: "Device x" },
        });
    });

    it("takes the song as a queued one when an older app's queue doesn't have it there", async () => {
        const player = fakePlayer();
        await devices.playHere(player as never, device("x", { state: report({ trackId: "c", queue: { source: null, trackIds: ["zz"], index: 0 } }) }));
        // Nothing of the main queue is here, so it has no source.
        expect(takenOver(player)[0]).toMatchObject({ tracks: [], current: song("c"), source: null });
    });

    it("says when the song isn't in the library", async () => {
        const player = fakePlayer();
        await devices.playHere(player as never, device("x", { state: report({ trackId: "zz", queue: { source: null, trackIds: ["zz"], index: 0 } }) }));
        expect(mockNotify).toHaveBeenCalledWith("That song isn't in the library.");
        expect(player.takeOver).not.toHaveBeenCalled();
    });

    it("does nothing for a device playing nothing", async () => {
        const player = fakePlayer();
        await devices.playHere(player as never, device("x", { state: null }));
        await devices.playHere(player as never, device("x", { state: report({ trackId: null }) }));
        expect(player.takeOver).not.toHaveBeenCalled();
    });
});
