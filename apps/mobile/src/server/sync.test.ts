import type { Track } from "@music/shared-types";

const mockClient = {
    library: jest.fn(async () => ({ tracks: [] as Track[] })),
    libraryUploadUrl: (path: string) => `http://srv/upload/${path}`,
    authHeaders: () => ({ Authorization: "Bearer t" }),
};
const mockSession = { status: { kind: "online" } as { kind: string } };
jest.mock("./session", () => ({
    serverClient: jest.fn(async () => mockClient),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    useSession: { getState: () => mockSession },
}));
const mockCollections = {
    loadCollections: jest.fn(async () => {}),
    syncCollections: jest.fn(async () => {}),
    localUserStore: jest.fn(() => "LOCAL"),
    invalidate: jest.fn(),
    serverStore: jest.fn((): { invalidate: () => void } | null => ({ invalidate: mockCollections.invalidate })),
};
jest.mock("../library/collections-store", () => ({
    loadCollections: () => mockCollections.loadCollections(),
    syncCollections: () => mockCollections.syncCollections(),
    localUserStore: () => mockCollections.localUserStore(),
    serverStore: () => mockCollections.serverStore(),
}));
const mockScan = jest.fn(async (): Promise<Track[]> => []);
jest.mock("../library/folder", () => ({
    ...jest.requireActual("../library/folder"),
    scanFolder: () => mockScan(),
}));
const mockLibrary = { refreshLibrary: jest.fn(async () => {}), rescanFolder: jest.fn(async () => {}) };
jest.mock("../library/library-store", () => ({
    refreshLibrary: () => mockLibrary.refreshLibrary(),
    rescanFolder: () => mockLibrary.rescanFolder(),
}));
const mockSyncDownloads = jest.fn(async () => {});
jest.mock("../offline/downloads", () => ({ syncDownloads: () => mockSyncDownloads() }));
const mockCopyOnce = jest.fn(async (..._args: unknown[]) => false);
jest.mock("@music/sync", () => ({
    ...jest.requireActual("@music/sync"),
    copyCollectionsOnce: (...args: unknown[]) => mockCopyOnce(...args),
}));

import { fs } from "../../test/fake-file-system";
import { updateSettings } from "../settings";
import { runSync, useSync } from "./sync";

const SERVER = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "Home", deviceId: "d" };
const song = (id: string, uri = `/storage/Music/${id}.m4a`): Track => ({ id, title: id, sourceId: "local", uri });
const sync = () => useSync.getState();
let upload: jest.Mock;

beforeEach(() => {
    updateSettings({ server: SERVER, musicFolder: "/storage/Music" });
    mockSession.status = { kind: "online" };
    useSync.setState({ running: false, step: null, upload: null, error: null, syncedAt: null });
    jest.clearAllMocks();
    mockClient.library.mockResolvedValue({ tracks: [] });
    mockScan.mockResolvedValue([]);
    mockCopyOnce.mockResolvedValue(false);
    mockCollections.serverStore.mockReturnValue({ invalidate: mockCollections.invalidate });
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(Date, "now").mockReturnValue(1234);
    upload = jest.fn(async () => ({ status: 200, body: "" }));
    fs.upload = upload;
});
afterEach(() => jest.restoreAllMocks());

it("sends offline changes, loads the library and saves downloads, step by step", async () => {
    const steps: (string | null)[] = [];
    const unsubscribe = useSync.subscribe(s => steps.push(s.step));
    await runSync();
    unsubscribe();
    expect(steps.filter((s, i) => s !== steps[i - 1])).toEqual([
        null,
        "Sending changes made offline…",
        "Copying this phone's playlists and likes…",
        "Loading the library…",
        "Saving downloaded playlists…",
        null,
    ]);
    expect(mockCollections.syncCollections).toHaveBeenCalled();
    expect(mockCopyOnce).toHaveBeenCalledWith("srv", "LOCAL", mockClient);
    expect(mockCollections.loadCollections).not.toHaveBeenCalled();
    expect(mockLibrary.refreshLibrary).toHaveBeenCalledTimes(1);
    expect(mockSyncDownloads).toHaveBeenCalled();
    expect(sync()).toEqual({ running: false, step: null, upload: null, error: null, syncedAt: 1234 });
});

it("reloads playlists after copying the phone's own the first time", async () => {
    mockCopyOnce.mockResolvedValue(true);
    await runSync();
    expect(mockCollections.invalidate).toHaveBeenCalled();
    expect(mockCollections.loadCollections).toHaveBeenCalled();

    mockCollections.serverStore.mockReturnValue(null);
    await runSync();
    expect(mockCollections.loadCollections).toHaveBeenCalledTimes(2);
});

it("does nothing without a server or offline", async () => {
    mockSession.status = { kind: "offline" };
    await runSync();
    updateSettings({ server: null });
    mockSession.status = { kind: "online" };
    await runSync();
    expect(mockCollections.syncCollections).not.toHaveBeenCalled();
    expect(sync().running).toBe(false);
});

it("records what failed", async () => {
    mockCollections.syncCollections.mockRejectedValueOnce(new Error("offline"));
    await runSync();
    expect(sync()).toMatchObject({ running: false, step: null, error: "offline", syncedAt: null });
    // The next sync clears it.
    await runSync();
    expect(sync()).toMatchObject({ error: null, syncedAt: 1234 });
});

it("runs once more after the running sync when asked meanwhile, not more", async () => {
    let release!: () => void;
    mockCollections.syncCollections.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
    const first = runSync();
    expect(runSync()).toBe(first);
    expect(runSync()).toBe(first);
    expect(sync().running).toBe(true);
    release();
    await first;
    expect(mockCollections.syncCollections).toHaveBeenCalledTimes(2);
});

it("doesn't run again after going offline meanwhile", async () => {
    let release!: () => void;
    mockCollections.syncCollections.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
    const first = runSync();
    void runSync();
    mockSession.status = { kind: "offline" };
    release();
    await first;
    expect(mockCollections.syncCollections).toHaveBeenCalledTimes(1);
});

describe("uploading the music folder", () => {
    it("uploads the songs the server lacks, keeping their folders", async () => {
        mockScan.mockResolvedValue([song("a"), song("b", "/storage/Music/Album/b.m4a")]);
        mockClient.library.mockResolvedValue({ tracks: [song("a", "/srv/a.m4a")] });
        const uploads: { done: number; total: number }[] = [];
        const unsubscribe = useSync.subscribe(s => s.upload && uploads.push(s.upload));
        await runSync();
        unsubscribe();
        expect(upload).toHaveBeenCalledTimes(1);
        expect(upload.mock.calls[0]).toEqual([
            "file:///storage/Music/Album/b.m4a",
            "http://srv/upload/Album/b.m4a",
            { httpMethod: "PUT", headers: { Authorization: "Bearer t", "Content-Type": "application/octet-stream" } },
        ]);
        expect(uploads[0]).toEqual({ done: 0, total: 1 });
        expect(uploads.at(-1)).toEqual({ done: 1, total: 1 });
        expect(mockLibrary.rescanFolder).toHaveBeenCalled();
        expect(mockLibrary.refreshLibrary).toHaveBeenCalledTimes(2);
        expect(console.warn).not.toHaveBeenCalled();
    });

    it("carries on past failed uploads and lists them", async () => {
        mockScan.mockResolvedValue([song("a"), song("b"), song("c")]);
        upload
            .mockResolvedValueOnce({ status: 500, body: "" })
            .mockRejectedValueOnce(new Error("reset"))
            .mockResolvedValueOnce({ status: 201, body: "" });
        await runSync();
        expect(upload).toHaveBeenCalledTimes(3);
        expect(console.warn).toHaveBeenCalledWith("2 song(s) couldn't be uploaded:", ["a.m4a: HTTP 500", "b.m4a: reset"]);
        expect(sync().syncedAt).toBe(1234);
    });

    it("stops uploading once offline", async () => {
        mockScan.mockResolvedValue([song("a"), song("b")]);
        upload.mockImplementationOnce(async () => {
            mockSession.status = { kind: "offline" };
            return { status: 200, body: "" };
        });
        await runSync();
        expect(upload).toHaveBeenCalledTimes(1);
    });

    it("skips uploading with nothing missing or no music folder", async () => {
        mockScan.mockResolvedValue([song("a")]);
        mockClient.library.mockResolvedValue({ tracks: [song("a")] });
        await runSync();
        updateSettings({ musicFolder: null });
        await runSync();
        expect(mockScan).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
        expect(mockLibrary.rescanFolder).not.toHaveBeenCalled();
    });
});
