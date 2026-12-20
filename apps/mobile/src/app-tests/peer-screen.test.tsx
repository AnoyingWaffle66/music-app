// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
const mockUnwatch = jest.fn();
jest.mock("../peer/peer-session", () => ({
    usePeerSession: mockStore({ status: null, busy: false, error: null, pairable: [] }),
    addPeerAddress: jest.fn(async () => true),
    closePairing: jest.fn(async () => {}),
    joinPeerLibrary: jest.fn(async () => {}),
    leavePeerSync: jest.fn(async () => true),
    openPairing: jest.fn(async () => {}),
    refreshPeerStatus: jest.fn(async () => {}),
    removePeerAddress: jest.fn(async () => {}),
    removePeerDevice: jest.fn(async () => {}),
    renamePeerDevice: jest.fn(async () => {}),
    startPeerNode: jest.fn(async () => {}),
    startPeerSync: jest.fn(async () => true),
    watchPairableDevices: jest.fn(() => mockUnwatch),
}));
jest.mock("../ui/prompt-store", () => ({ promptText: jest.fn() }));
jest.mock("../ui/toast-store", () => ({ notify: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { Alert, type AlertButton } from "react-native";
import PeerScreen from "../app/peer";
import {
    addPeerAddress,
    closePairing,
    joinPeerLibrary,
    leavePeerSync,
    openPairing,
    refreshPeerStatus,
    removePeerAddress,
    removePeerDevice,
    renamePeerDevice,
    startPeerNode,
    startPeerSync,
    usePeerSession,
    watchPairableDevices,
    type PeerDevice,
} from "../peer/peer-session";
import { updateSettings } from "../settings";
import { promptText } from "../ui/prompt-store";
import { notify } from "../ui/toast-store";

const set = (state: object) => act(async () => (usePeerSession as unknown as { setState: (s: object) => void }).setState(state));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const flush = () => act(async () => {});
const spinners = () => screen.container.queryAll(node => node.type === "ActivityIndicator");
/** Presses the button labelled `text` in the alert last shown. */
async function answerAlert(text: string) {
    const buttons = jest.mocked(Alert.alert).mock.lastCall![2] as AlertButton[];
    await act(async () => buttons.find(button => button.text === text)!.onPress!());
}

const device = (id: string, change: Partial<PeerDevice> = {}): PeerDevice =>
    ({ id, name: `Device ${id}`, online: false, lastSyncAt: null, thisDevice: false, ...change }) as PeerDevice;
const status = (change: object = {}) => ({
    enabled: true,
    devices: [device("me", { name: "Pixel", thisDevice: true }), device("pc", { online: true }), device("old"), device("laptop", { lastSyncAt: "2026-12-01T10:00:00Z" })],
    pairingCode: null,
    addresses: ["192.168.1.5:47821"],
    port: 47821,
    manualAddresses: [],
    movedToServer: null,
    ...change,
});

beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    updateSettings({ server: null });
    await set({ status: null, busy: false, error: null, pairable: [] });
});
afterEach(() => jest.restoreAllMocks());

it("isn't available with a server", async () => {
    updateSettings({ server: { url: "http://server" } } as never);
    await render(<PeerScreen />);
    expect(screen.getByText(/Not available while this phone uses a server/)).toBeOnTheScreen();
    expect(startPeerNode).not.toHaveBeenCalled();
    expect(screen.queryByText("Join your computer")).toBeNull();
});

it("starts the sync node, and ignores it failing", async () => {
    jest.mocked(startPeerNode).mockRejectedValueOnce(new Error("no network"));
    await render(<PeerScreen />);
    await flush();
    expect(startPeerNode).toHaveBeenCalled();
    expect(screen.getByText("Join your computer")).toBeOnTheScreen();
});

describe("before syncing", () => {
    it("looks for devices showing a code, and stops looking on leaving", async () => {
        await render(<PeerScreen />);
        expect(watchPairableDevices).toHaveBeenCalled();
        expect(screen.getByText("Looking for devices showing a code on this network…")).toBeOnTheScreen();
        await screen.unmount();
        expect(mockUnwatch).toHaveBeenCalled();
    });

    it("joins a device picked from the list with its code", async () => {
        await set({ pairable: [{ deviceId: "d1", name: "Desktop", address: "10.0.0.2:47821" }, { deviceId: "d2", name: "", address: "10.0.0.3:47821" }] });
        await render(<PeerScreen />);
        expect(screen.getByText("Unnamed device")).toBeOnTheScreen();
        expect(screen.queryByText("icon:check")).toBeNull();
        await press("Desktop");
        expect(screen.getByText("icon:check")).toBeOnTheScreen();
        expect(screen.getByPlaceholderText(/Pick a device above/).props.value).toBe("10.0.0.2:47821");

        await press("Join");
        expect(joinPeerLibrary).not.toHaveBeenCalled(); // no code yet
        await fireEvent.changeText(screen.getByPlaceholderText("ABCD-EFGH"), "abcd-efg");
        await press("Join");
        expect(joinPeerLibrary).not.toHaveBeenCalled(); // seven characters
        await fireEvent.changeText(screen.getByPlaceholderText("ABCD-EFGH"), "abcd-efgh");
        expect(screen.getByPlaceholderText("ABCD-EFGH").props.value).toBe("ABCD-EFGH");
        await press("Join");
        expect(joinPeerLibrary).toHaveBeenCalledWith("10.0.0.2:47821", "ABCD-EFGH");
    });

    it("joins a typed address, and shows the error under Join", async () => {
        await render(<PeerScreen />);
        await fireEvent.changeText(screen.getByPlaceholderText(/Pick a device above/), "192.168.1.20:47821");
        await fireEvent.changeText(screen.getByPlaceholderText("ABCD-EFGH"), "ABCDEFGH");
        await set({ error: "Wrong code" });
        expect(screen.queryByText("Wrong code")).toBeNull(); // not pressed yet
        await press("Join");
        expect(joinPeerLibrary).toHaveBeenCalledWith("192.168.1.20:47821", "ABCDEFGH");
        expect(screen.getAllByText("Wrong code")).toHaveLength(1);
    });

    it("spins and locks the fields while busy", async () => {
        await set({ busy: true });
        await render(<PeerScreen />);
        expect(spinners()).toHaveLength(1);
        expect(screen.queryByText("Join")).toBeNull();
        expect(screen.getByPlaceholderText("ABCD-EFGH").props.editable).toBe(false);
        await press("Start syncing");
        expect(startPeerSync).not.toHaveBeenCalled();
    });

    it("starts syncing here, and says so", async () => {
        await render(<PeerScreen />);
        await press("Start syncing");
        await flush();
        expect(startPeerSync).toHaveBeenCalled();
        expect(notify).toHaveBeenCalledWith("Syncing is on. Add a device next.");
    });

    it("shows the error under Start syncing when it fails", async () => {
        jest.mocked(startPeerSync).mockResolvedValueOnce(false);
        await render(<PeerScreen />);
        await press("Start syncing");
        await set({ error: "Couldn't start" });
        expect(notify).not.toHaveBeenCalled();
        expect(screen.getByText("Couldn't start")).toBeOnTheScreen();
    });
});

describe("while syncing", () => {
    beforeEach(() => set({ status: status() }));

    it("lists the devices and how recently each synced", async () => {
        await render(<PeerScreen />);
        expect(screen.getByText("Pixel (this phone)")).toBeOnTheScreen();
        expect(screen.getByText("Online")).toBeOnTheScreen();
        expect(screen.getByText("Not reached yet")).toBeOnTheScreen();
        expect(screen.getByText(`Last synced ${new Date("2026-12-01T10:00:00Z").toLocaleString()}`)).toBeOnTheScreen();
        expect(screen.getByText(/This phone’s: 192.168.1.5:47821\./)).toBeOnTheScreen();
        expect(watchPairableDevices).not.toHaveBeenCalled();
    });

    it("renames this phone", async () => {
        await render(<PeerScreen />);
        await press("icon:edit");
        const [title, placeholder, initial, submit] = jest.mocked(promptText).mock.calls[0];
        expect([title, placeholder, initial]).toEqual(["Rename this phone", "Name", "Pixel"]);
        submit("My phone");
        expect(renamePeerDevice).toHaveBeenCalledWith("My phone");
    });

    it("removes another device once confirmed", async () => {
        await render(<PeerScreen />);
        await fireEvent.press(screen.getAllByText("icon:delete-outline")[1]);
        expect(jest.mocked(Alert.alert).mock.lastCall![0]).toBe("Remove “Device old”?");
        await answerAlert("Remove");
        expect(removePeerDevice).toHaveBeenCalledWith("old");
    });

    it("refreshes every ten seconds, and closes pairing on leaving", async () => {
        jest.useFakeTimers();
        try {
            await render(<PeerScreen />);
            await act(async () => jest.advanceTimersByTime(20_000));
            expect(refreshPeerStatus).toHaveBeenCalledTimes(2);
            await screen.unmount();
            expect(closePairing).toHaveBeenCalled();
            jest.advanceTimersByTime(20_000);
            expect(refreshPeerStatus).toHaveBeenCalledTimes(2);
        } finally {
            jest.useRealTimers();
        }
    });

    it("shows a pairing code, and closes it", async () => {
        await render(<PeerScreen />);
        await press("Show a code");
        expect(openPairing).toHaveBeenCalled();
        await set({ status: status({ pairingCode: "WXYZ-1234", addresses: ["192.168.1.5:47821", "10.0.0.9:47821"] }) });
        expect(screen.getByText("WXYZ-1234")).toBeOnTheScreen();
        expect(screen.getByText(/This phone’s address: 192.168.1.5:47821 or 10.0.0.9:47821\./)).toBeOnTheScreen();
        await press("Done");
        expect(closePairing).toHaveBeenCalled();
    });

    it("gives the port when the phone's address isn't known", async () => {
        await set({ status: status({ pairingCode: "WXYZ-1234", addresses: [] }) });
        await render(<PeerScreen />);
        expect(screen.getByText(/This phone’s address: port 47821\./)).toBeOnTheScreen();
        expect(screen.getByText(/This phone’s: port 47821\./)).toBeOnTheScreen();
    });

    it("can't show a code while busy", async () => {
        await set({ busy: true });
        await render(<PeerScreen />);
        await press("Show a code");
        expect(openPairing).not.toHaveBeenCalled();
    });

    it("adds an address, clearing the field", async () => {
        await render(<PeerScreen />);
        await press("Add address");
        expect(addPeerAddress).not.toHaveBeenCalled(); // empty
        await fireEvent.changeText(screen.getByPlaceholderText("e.g. 192.168.1.20:47821"), "10.0.0.2:47821");
        await press("Add address");
        await flush();
        expect(addPeerAddress).toHaveBeenCalledWith("10.0.0.2:47821");
        expect(screen.getByPlaceholderText("e.g. 192.168.1.20:47821").props.value).toBe("");
    });

    it("keeps the address and shows the error under it when adding fails", async () => {
        jest.mocked(addPeerAddress).mockResolvedValueOnce(false);
        await set({ error: "Can't reach it" });
        await render(<PeerScreen />);
        const errorAt = () => screen.toJSON() && JSON.stringify(screen.toJSON()).indexOf("Can't reach it");
        const top = errorAt();
        await fireEvent.changeText(screen.getByPlaceholderText("e.g. 192.168.1.20:47821"), "10.0.0.2:1");
        await press("Add address");
        await flush();
        expect(screen.getByPlaceholderText("e.g. 192.168.1.20:47821").props.value).toBe("10.0.0.2:1");
        expect(screen.getAllByText("Can't reach it")).toHaveLength(1);
        expect(errorAt()).toBeGreaterThan(top as number); // moved from the top to under the field
    });

    it("lists saved addresses, and removes one", async () => {
        await set({ status: status({ manualAddresses: ["10.0.0.2:47821", "10.0.0.3:47821"] }) });
        await render(<PeerScreen />);
        expect(screen.getByText("10.0.0.3:47821")).toBeOnTheScreen();
        await fireEvent.press(screen.getAllByText("icon:close")[1]);
        expect(removePeerAddress).toHaveBeenCalledWith("10.0.0.3:47821");
    });

    it("stops syncing once confirmed", async () => {
        await render(<PeerScreen />);
        await press("Stop syncing");
        expect(jest.mocked(Alert.alert).mock.lastCall![0]).toBe("Stop syncing?");
        await answerAlert("Stop syncing");
        expect(leavePeerSync).toHaveBeenCalled();
        expect(notify).toHaveBeenCalledWith("Stopped syncing");
    });

    it("says nothing when stopping fails", async () => {
        jest.mocked(leavePeerSync).mockResolvedValueOnce(false);
        await render(<PeerScreen />);
        await press("Stop syncing");
        await answerAlert("Stop syncing");
        expect(notify).not.toHaveBeenCalled();
    });

    it("says when the library moved to a server, and stops syncing without asking", async () => {
        await set({ status: status({ movedToServer: { host: "music.home" } }) });
        await render(<PeerScreen />);
        expect(screen.getByText(/This library moved to a server \(music.home\)/)).toBeOnTheScreen();
        await fireEvent.press(screen.getAllByText("Stop syncing")[0]);
        expect(Alert.alert).not.toHaveBeenCalled();
        expect(leavePeerSync).toHaveBeenCalled();
    });
});
