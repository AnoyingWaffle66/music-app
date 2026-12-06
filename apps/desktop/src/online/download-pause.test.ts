import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings, mergeSettings } from "../settings";
import { sessionMock } from "../test/session-mock";
import { invokeCalls, onInvoke } from "../test/tauri";
import {
    applySavedDownloadPause,
    applyServerDownloadPause,
    loadServerDownloadPause,
    localDownloadsPaused,
    setDownloadsPaused,
    useDownloadPause,
    useDownloadsPaused,
} from "./download-pause";
import { flush } from "../test/fixtures";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);
const continueSpotifyImport = vi.fn();
vi.mock("../spotify/import-store", () => ({ continueSpotifyImport: () => continueSpotifyImport() }));

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

beforeEach(() => {
    sessionMock.reset();
    mergeSettings({ server: null, downloadsPaused: false });
    useDownloadPause.setState({ local: false, server: null });
    continueSpotifyImport.mockClear();
    onInvoke("set_downloads_paused", null);
});

describe("download pause", () => {
    it("pauses this app's downloads and remembers it", async () => {
        await setDownloadsPaused(true);
        expect(localDownloadsPaused()).toBe(true);
        expect(loadSettings().downloadsPaused).toBe(true);
        expect(invokeCalls("set_downloads_paused")).toEqual([{ paused: true }]);
        expect(continueSpotifyImport).not.toHaveBeenCalled();
        await setDownloadsPaused(false);
        expect(continueSpotifyImport).toHaveBeenCalled();
    });

    it("pauses the server's downloads while connected", async () => {
        mergeSettings({ server });
        sessionMock.module.useServerSession.setState({ status: { kind: "online" } });
        sessionMock.state.client = { setDownloadsPaused: vi.fn(async () => {}), downloadsPaused: vi.fn(async () => true) };
        await setDownloadsPaused(true);
        expect(sessionMock.state.client.setDownloadsPaused).toHaveBeenCalledWith(true);
        expect(useDownloadPause.getState()).toEqual({ local: false, server: true });
        expect(invokeCalls("set_downloads_paused")).toEqual([]);
    });

    it("shows the flag in use", () => {
        const { result } = renderHook(() => useDownloadsPaused());
        expect(result.current).toBe(false);
        act(() => useDownloadPause.setState({ local: true }));
        expect(result.current).toBe(true);

        mergeSettings({ server });
        act(() => sessionMock.module.useServerSession.setState({ status: { kind: "online" } }));
        // The server hasn't said yet: this app's flag.
        expect(result.current).toBe(true);
        act(() => applyServerDownloadPause(false));
        expect(result.current).toBe(false);
    });

    it("loads the server's flag, treating an old server as never paused", async () => {
        sessionMock.state.client = { downloadsPaused: vi.fn(async () => true) };
        await loadServerDownloadPause();
        expect(useDownloadPause.getState().server).toBe(true);
        sessionMock.state.client = { downloadsPaused: vi.fn(async () => Promise.reject(new Error("404"))) };
        await loadServerDownloadPause();
        expect(useDownloadPause.getState().server).toBe(false);
    });

    it("applies the saved flag once at start, logging a failure", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        useDownloadPause.setState({ local: true });
        applySavedDownloadPause();
        expect(invokeCalls("set_downloads_paused")).toEqual([{ paused: true }]);
        onInvoke("set_downloads_paused", () => Promise.reject("x"));
        applySavedDownloadPause();
        await flush();
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });
});
