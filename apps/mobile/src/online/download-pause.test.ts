const mockClient = {
    setDownloadsPaused: jest.fn(async (_paused: boolean) => {}),
    downloadsPaused: jest.fn(async () => false),
};
jest.mock("../server/session", () => {
    const { create } = jest.requireActual("zustand");
    return {
        serverClient: jest.fn(async () => mockClient),
        useSession: create(() => ({ status: { kind: "online" } })),
        describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    };
});
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));

import { act, renderHook } from "@testing-library/react-native";
import { core } from "../../test/fake-native";
import { useSession } from "../server/session";
import { settings, updateSettings } from "../settings";
import * as pause from "./download-pause";

const SERVER = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
const online = (kind: string) => (useSession as unknown as { setState: (s: unknown) => void }).setState({ status: { kind } });

beforeEach(async () => {
    jest.clearAllMocks();
    mockClient.downloadsPaused.mockResolvedValue(false);
    updateSettings({ server: SERVER, downloadsPaused: false });
    online("online");
    core.handle("setDownloadsPaused", () => null);
    // The server's flag is module state: back to "not said yet".
    pause.applyServerDownloadPause(null as never);
});

describe("the flag shown", () => {
    it("is the server's while connected, once it has said; otherwise the phone's", async () => {
        updateSettings({ downloadsPaused: true });
        const { result } = await renderHook(() => pause.useDownloadsPaused());
        // The server hasn't said yet.
        expect(result.current).toBe(true);
        await act(async () => pause.applyServerDownloadPause(false));
        expect(result.current).toBe(false);
        await act(async () => online("offline"));
        expect(result.current).toBe(true);
        await act(async () => {
            online("online");
            updateSettings({ server: null });
        });
        expect(result.current).toBe(true);
    });
});

describe("pausing", () => {
    it("pauses the server's downloads while connected", async () => {
        await pause.setDownloadsPaused(true);
        expect(mockClient.setDownloadsPaused).toHaveBeenCalledWith(true);
        expect(settings().downloadsPaused).toBe(false);
        const { result } = await renderHook(() => pause.useDownloadsPaused());
        expect(result.current).toBe(true);
    });

    it("pauses the phone's own otherwise, and tells listeners when resumed", async () => {
        online("offline");
        const resumed = jest.fn();
        const off = pause.onLocalResume(resumed);
        await pause.setDownloadsPaused(true);
        expect(settings().downloadsPaused).toBe(true);
        expect(pause.localDownloadsPaused()).toBe(true);
        expect(core.callsOf("setDownloadsPaused")).toEqual([{ paused: true }]);
        expect(resumed).not.toHaveBeenCalled();
        await pause.setDownloadsPaused(false);
        expect(resumed).toHaveBeenCalledTimes(1);
        off();
        await pause.setDownloadsPaused(false);
        expect(resumed).toHaveBeenCalledTimes(1);
    });

    it("says when it couldn't", async () => {
        mockClient.setDownloadsPaused.mockRejectedValueOnce(new Error("offline"));
        await pause.setDownloadsPaused(true);
        expect(mockNotify).toHaveBeenCalledWith("Couldn't pause downloads: offline");
        online("offline");
        core.handle("setDownloadsPaused", () => {
            throw { kind: "other", message: "core down" };
        });
        await pause.setDownloadsPaused(false);
        expect(mockNotify).toHaveBeenLastCalledWith("Couldn't resume downloads: core down");
    });
});

describe("at start and on connecting", () => {
    it("tells music-core the saved flag", async () => {
        updateSettings({ downloadsPaused: true });
        await pause.applySavedDownloadPause();
        expect(core.callsOf("setDownloadsPaused")).toEqual([{ paused: true }]);
    });

    it("warns when music-core can't take it", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        core.handle("setDownloadsPaused", () => {
            throw "not ready";
        });
        await pause.applySavedDownloadPause();
        expect(warn).toHaveBeenCalledWith("Couldn't apply the download pause: CoreError: not ready");
        warn.mockRestore();
    });

    it("loads the server's flag, taking an older server as never paused", async () => {
        const { result } = await renderHook(() => pause.useDownloadsPaused());
        mockClient.downloadsPaused.mockResolvedValue(true);
        await act(() => pause.loadServerDownloadPause());
        expect(result.current).toBe(true);
        mockClient.downloadsPaused.mockRejectedValue(new Error("404"));
        await act(() => pause.loadServerDownloadPause());
        expect(result.current).toBe(false);
    });
});
