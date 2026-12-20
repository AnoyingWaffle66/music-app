// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("@expo/vector-icons", () => {
    const MaterialIcons = ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`);
    MaterialIcons.glyphMap = {};
    return { MaterialIcons };
});
jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("../ui/Cover", () => ({ Cover: ({ trackId }: { trackId: string }) => mockElement("Text", null, `cover:${trackId}`) }));
jest.mock("../library/library-store", () => ({ useLibrary: mockStore({ byId: new Map() }) }));
jest.mock("../server/devices", () => ({
    livePosition: jest.requireActual("@music/sync").livePosition,
    useDevices: mockStore({ devices: [], loading: false, error: null }),
    loadDevices: jest.fn(async () => {}),
    playHere: jest.fn(async () => {}),
    removeDevice: jest.fn(async () => {}),
    sendRemoteCommand: jest.fn(async () => {}),
}));

import type { DevicePlayback, PlaybackReport } from "@music/api-client";
import type { Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { Alert, type AlertButton } from "react-native";
import { fakePlayer } from "../../test/fake-player";
import DevicesScreen from "../app/(tabs)/devices";
import { useLibrary } from "../library/library-store";
import { loadDevices, playHere, removeDevice, sendRemoteCommand, useDevices } from "../server/devices";

const NOW = new Date("2026-12-19T12:00:00Z").getTime();
const set = (store: unknown, state: object) => act(async () => (store as { setState: (s: object) => void }).setState(state));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const song = (id: string, change: Partial<Track> = {}): Track => ({ id, title: `Song ${id}`, artist: "Band", sourceId: "s", uri: `${id}.m4a`, ...change });
const report = (change: Partial<PlaybackReport> = {}): PlaybackReport =>
    ({ trackId: "a", playing: true, position: 30, positionAt: NOW, duration: 200, queue: null, ...change }) as unknown as PlaybackReport;
const device = (id: string, change: Partial<DevicePlayback> = {}): DevicePlayback => ({
    deviceId: id,
    deviceName: `Device ${id}`,
    current: false,
    online: true,
    state: null,
    updatedAt: null,
    ...change,
});

beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    await set(useLibrary, { byId: new Map([["a", song("a")], ["b", song("b", { artist: undefined })]]) });
    await set(useDevices, { devices: [], loading: false, error: null });
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

it("loads the devices, and says when there are no others", async () => {
    await set(useDevices, { devices: [device("me", { current: true })] });
    await render(<DevicesScreen />);
    expect(loadDevices).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No other devices are paired with the server yet.")).toBeOnTheScreen();
    expect(screen.queryByText("Device me")).toBeNull();
});

it("says nothing about an empty list while loading, and shows the error", async () => {
    await set(useDevices, { loading: true, error: "Server unreachable" });
    await render(<DevicesScreen />);
    expect(screen.queryByText(/No other devices/)).toBeNull();
    expect(screen.getByText("Server unreachable")).toBeOnTheScreen();
});

it("reloads when pulled down", async () => {
    await render(<DevicesScreen />);
    const control = screen.container.queryAll(node => node.props.refreshControl !== undefined)[0].props.refreshControl;
    await act(async () => control.props.onRefresh());
    expect(loadDevices).toHaveBeenCalledTimes(2);
});

it("lists online devices first, with what each plays", async () => {
    await set(useDevices, {
        devices: [
            device("old", { online: false, state: report({ playing: false, trackId: "b", position: 61 }) }),
            device("pc", { state: report() }),
            device("idle"),
            device("unknown", { state: report({ trackId: "zzz" }) }),
        ],
    });
    await render(<DevicesScreen />);
    const names = screen.getAllByText(/^Device /).map(node => node.props.children);
    expect(names).toEqual(["Device pc", "Device idle", "Device unknown", "Device old"]);
    expect(screen.getAllByText("Online")).toHaveLength(3);
    expect(screen.getByText("Offline")).toBeOnTheScreen();
    expect(screen.getAllByText("Not playing")).toHaveLength(2); // nothing loaded, or a song not in the library
    expect(screen.getByText("cover:a")).toBeOnTheScreen();
    expect(screen.getByText("Band")).toBeOnTheScreen();
    expect(screen.getByText("Unknown artist")).toBeOnTheScreen();
    expect(screen.getByText("Paused · 1:01 / 3:20")).toBeOnTheScreen();
    // Only the online device can be controlled.
    expect(screen.getAllByText("icon:skip-next")).toHaveLength(1);
    expect(screen.getAllByText("Play here")).toHaveLength(2);
});

it("moves the position on while the device plays", async () => {
    await set(useDevices, { devices: [device("pc", { state: report() })] });
    await render(<DevicesScreen />);
    expect(screen.getByText("Playing · 0:30 / 3:20")).toBeOnTheScreen();
    await act(async () => jest.advanceTimersByTime(5000));
    expect(screen.getByText("Playing · 0:35 / 3:20")).toBeOnTheScreen();
});

it("controls the device remotely, and plays here", async () => {
    const pc = device("pc", { state: report() });
    await set(useDevices, { devices: [pc] });
    await render(<DevicesScreen />);
    await press("icon:skip-previous");
    await press("icon:pause");
    await press("icon:skip-next");
    expect(jest.mocked(sendRemoteCommand).mock.calls).toEqual([
        [pc, { kind: "previous" }],
        [pc, { kind: "toggle" }],
        [pc, { kind: "next" }],
    ]);
    await press("Play here");
    expect(playHere).toHaveBeenCalledWith(fakePlayer, pc);
});

it("offers play when the device is paused", async () => {
    await set(useDevices, { devices: [device("pc", { state: report({ playing: false }) })] });
    await render(<DevicesScreen />);
    expect(screen.getByText("icon:play-arrow")).toBeOnTheScreen();
});

it("removes a device once confirmed", async () => {
    const pc = device("pc");
    await set(useDevices, { devices: [pc] });
    await render(<DevicesScreen />);
    await press("Remove");
    const [title, , buttons] = jest.mocked(Alert.alert).mock.lastCall!;
    expect(title).toBe("Remove “Device pc”?");
    expect(removeDevice).not.toHaveBeenCalled();
    await act(async () => (buttons as AlertButton[]).find(button => button.text === "Remove")!.onPress!());
    expect(removeDevice).toHaveBeenCalledWith(pc);
});

it("stops ticking on leaving", async () => {
    const setInterval = jest.spyOn(globalThis, "setInterval");
    const clearInterval = jest.spyOn(globalThis, "clearInterval");
    await render(<DevicesScreen />);
    const ticker = setInterval.mock.results.find((_, i) => setInterval.mock.calls[i][1] === 1000)!.value;
    expect(clearInterval).not.toHaveBeenCalledWith(ticker);
    await screen.unmount();
    expect(clearInterval).toHaveBeenCalledWith(ticker);
});
