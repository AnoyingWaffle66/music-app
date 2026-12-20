import type { ServerEventsOptions } from "@music/sync";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { flush } from "../test/fixtures";
import { onInvoke } from "../test/tauri";

const captured: { options: ServerEventsOptions | null; instance: { deviceId: string | null; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; restart: ReturnType<typeof vi.fn> } | null } = {
    options: null,
    instance: null,
};
vi.mock("@music/sync", async original => ({
    ...(await original<typeof import("@music/sync")>()),
    ServerEvents: class {
        deviceId: string | null = "me";
        start = vi.fn();
        stop = vi.fn();
        restart = vi.fn();
        constructor(options: ServerEventsOptions) {
            captured.options = options;
            captured.instance = this;
        }
    },
}));

const m = vi.hoisted(() => {
    const fn = () => vi.fn(async (..._args: unknown[]) => {});
    return {
        applyLibraryStatus: vi.fn(),
        connectionLost: fn(),
        url: { value: "http://tunnel" as string | null },
        refreshQuietly: fn(),
        refreshCollectionsQuietly: fn(),
        loadImportsFor: fn(),
        refreshDeletedSongs: fn(),
        loadServerDownloadPause: fn(),
        applyServerDownloadPause: fn(),
        loadDevices: fn(),
        applyServerDownloadUpdate: fn(),
        applyRedownloadUpdate: fn(),
        applyServerRedownloadDone: fn(),
        applyServerCoverChange: fn(),
        applyServerImportEvent: fn(),
        applyPlaybackEvent: fn(),
        applyPresenceEvent: fn(),
        applyCommandEvent: fn(),
        refreshHistory: fn(),
        forgetServerData: fn(),
        notify: fn(),
    };
});

vi.mock("./server-session", () => ({
    applyLibraryStatus: m.applyLibraryStatus,
    connectionLost: m.connectionLost,
    serverClient: async () => ({}),
    useServerSession: { getState: () => ({ url: m.url.value }) },
}));
vi.mock("../stores/library-store", () => ({ useLibraryStore: { getState: () => ({ refreshQuietly: m.refreshQuietly }) } }));
vi.mock("../stores/collections-store", () => ({ refreshCollectionsQuietly: m.refreshCollectionsQuietly }));
vi.mock("../spotify/import-store", () => ({ loadImportsFor: m.loadImportsFor, applyServerImportEvent: m.applyServerImportEvent }));
vi.mock("../stores/deleted-songs-store", () => ({ refreshDeletedSongs: m.refreshDeletedSongs }));
vi.mock("../online/download-pause", () => ({ loadServerDownloadPause: m.loadServerDownloadPause, applyServerDownloadPause: m.applyServerDownloadPause }));
vi.mock("../online/download-store", () => ({ applyServerDownloadUpdate: m.applyServerDownloadUpdate }));
vi.mock("../track-edit-actions", () => ({
    applyRedownloadUpdate: m.applyRedownloadUpdate,
    applyServerRedownloadDone: m.applyServerRedownloadDone,
    applyServerCoverChange: m.applyServerCoverChange,
}));
vi.mock("./playback-sync", () => ({
    loadDevices: m.loadDevices,
    applyPlaybackEvent: m.applyPlaybackEvent,
    applyPresenceEvent: m.applyPresenceEvent,
    applyCommandEvent: m.applyCommandEvent,
}));
vi.mock("./history-store", () => ({ refreshHistory: m.refreshHistory }));
vi.mock("./remove-server", () => ({ forgetServerData: m.forgetServerData }));
vi.mock("../stores/ui-store", () => ({ notify: m.notify }));

const { restartServerEvents, startServerEvents, stopServerEvents } = await import("./server-events");

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "n", deviceId: "d" };
const send = async (type: string, payload?: unknown) => {
    await captured.options!.onEvent({ type, payload });
    await flush(10);
};

beforeEach(() => {
    Object.values(m).forEach(value => typeof value === "function" && value.mockClear());
    m.url.value = "http://tunnel";
    mergeSettings({ server });
    captured.instance!.start.mockClear();
    captured.instance!.stop.mockClear();
});

describe("server events", () => {
    it("is wanted only with a server and a tunnel", () => {
        expect(captured.options!.wanted()).toBe(true);
        m.url.value = null;
        expect(captured.options!.wanted()).toBe(false);
        mergeSettings({ server: null });
        m.url.value = "x";
        expect(captured.options!.wanted()).toBe(false);
    });

    it("checks the SSH transport and reconnects it when lost", async () => {
        onInvoke("ssh_connected", true);
        await expect(captured.options!.transportUp!()).resolves.toBe(true);
        captured.options!.onTransportLost!();
        expect(m.connectionLost).toHaveBeenCalled();
    });

    it("starts, stops and restarts", () => {
        startServerEvents();
        stopServerEvents();
        restartServerEvents();
        expect(captured.instance!.start).toHaveBeenCalled();
        expect(captured.instance!.stop).toHaveBeenCalled();
        expect(captured.instance!.restart).toHaveBeenCalled();
    });

    it.each(["ready", "resync"])("catches up on everything after %s", async type => {
        vi.useFakeTimers();
        await send(type);
        await vi.advanceTimersByTimeAsync(500);
        await flush(10);
        for (const fn of [m.refreshQuietly, m.refreshCollectionsQuietly, m.refreshDeletedSongs, m.loadServerDownloadPause, m.loadDevices]) {
            expect(fn).toHaveBeenCalled();
        }
        expect(m.loadImportsFor).toHaveBeenCalledWith("server");
    });

    it("waits for a burst of library events to settle", async () => {
        vi.useFakeTimers();
        await send("library", { scanning: true });
        // Each shows the library's scan status at once.
        expect(m.applyLibraryStatus).toHaveBeenCalledWith({ scanning: true });
        await vi.advanceTimersByTimeAsync(300);
        await send("library");
        await vi.advanceTimersByTimeAsync(499);
        expect(m.refreshQuietly).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await flush(10);
        expect(m.refreshQuietly).toHaveBeenCalledTimes(1);
    });

    it("hands each event to its handler", async () => {
        await send("downloadsPaused", { paused: true });
        expect(m.applyServerDownloadPause).toHaveBeenCalledWith(true);
        await send("download", { jobId: "j" });
        expect(m.applyServerDownloadUpdate).toHaveBeenCalledWith({ jobId: "j" });
        await send("redownload", { trackId: "t" });
        expect(m.applyRedownloadUpdate).toHaveBeenCalledWith({ trackId: "t" });
        await send("redownloadDone", { oldId: "o", track: { id: "n" } });
        expect(m.applyServerRedownloadDone).toHaveBeenCalledWith("o", { id: "n" });
        await send("cover", { trackId: "t" });
        expect(m.applyServerCoverChange).toHaveBeenCalledWith("t");
        await send("deletedSongs");
        expect(m.refreshDeletedSongs).toHaveBeenCalled();
        await send("spotifyImport", { kind: "x" });
        expect(m.applyServerImportEvent).toHaveBeenCalledWith({ kind: "x" });
        await send("playback", { deviceId: "a" });
        expect(m.applyPlaybackEvent).toHaveBeenCalledWith({ deviceId: "a" });
        await send("presence", { online: [] });
        expect(m.applyPresenceEvent).toHaveBeenCalledWith({ online: [] });
        await send("command", { kind: "play" });
        expect(m.applyCommandEvent).toHaveBeenCalledWith({ kind: "play" }, "me");
        await send("history");
        expect(m.refreshHistory).toHaveBeenCalled();
        await send("something-new");
    });

    it("reloads playlists changed by another device, not this one", async () => {
        await send("collections", { by: "me" });
        expect(m.refreshCollectionsQuietly).not.toHaveBeenCalled();
        await send("collections", { by: "other" });
        await send("collections");
        expect(m.refreshCollectionsQuietly).toHaveBeenCalledTimes(2);
    });

    it("forgets the server when another device removed it", async () => {
        await send("serverRemoved", { by: "me" });
        expect(m.forgetServerData).not.toHaveBeenCalled();
        await send("serverRemoved", { by: "other" });
        expect(captured.instance!.stop).toHaveBeenCalled();
        expect(m.forgetServerData).toHaveBeenCalledWith("srv");
        expect(m.notify).toHaveBeenCalledWith(expect.stringContaining("removed from another device"));
    });

    it("still says so when the server setting is already gone", async () => {
        mergeSettings({ server: null });
        await send("serverRemoved", {});
        expect(m.forgetServerData).not.toHaveBeenCalled();
        expect(m.notify).toHaveBeenCalled();
    });

    it("pairs again when the server forgot this device", async () => {
        await send("unauthorized");
        expect(captured.instance!.stop).toHaveBeenCalled();
        expect(m.connectionLost).toHaveBeenCalledWith("The server asked this device to pair again.");
    });
});
