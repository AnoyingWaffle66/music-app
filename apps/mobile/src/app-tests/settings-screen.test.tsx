// Screens live in src/app, where every file is a route; their tests live here.
// A declaration, so the hoisted mock factories can call it.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}

jest.mock("expo-router", () => ({
    router: { push: jest.fn() },
    // Runs once, as when the screen first comes into focus.
    useFocusEffect: (effect: () => void) => jest.requireActual("react").useEffect(effect, [effect]),
}));
jest.mock("@expo/vector-icons", () => {
    const { Text } = jest.requireActual("react-native");
    const React = jest.requireActual("react");
    return { MaterialIcons: ({ name }: { name: string }) => React.createElement(Text, null, `icon:${name}`) };
});
jest.mock("../library/collections-store", () => ({ useCollections: mockStore({ pending: 0 }) }));
jest.mock("../library/deleted-songs", () => ({ loadDeletedSongs: jest.fn(async () => {}), useDeletedSongs: mockStore({ songs: [], loaded: false }) }));
jest.mock("../library/folder", () => ({
    ensureFolderPermission: jest.fn(async () => true),
    pickMusicFolder: jest.fn(async () => true),
    chooseDefaultMusicFolder: jest.fn(),
    useFolder: mockStore({ paths: new Map(), permission: "granted" }),
}));
jest.mock("../library/library-store", () => ({
    refreshLibrary: jest.fn(async () => {}),
    rescanFolder: jest.fn(async () => {}),
    useLibrary: mockStore({ tracks: [] }),
}));
jest.mock("../server/leave", () => ({ leaveServer: jest.fn(async () => true), resetLeaving: jest.fn(), useLeaving: mockStore({ phase: "idle" }) }));
jest.mock("../server/sync", () => ({
    runSync: jest.fn(async () => {}),
    useSync: mockStore({ running: false, step: null, upload: null, error: null, syncedAt: null }),
}));
jest.mock("../online/upload", () => ({ uploadFromPhone: jest.fn(async () => {}), useUploads: mockStore({ progress: null, last: null }) }));
jest.mock("../playback/song-cache", () => ({
    CACHE_LIMITS_MB: [256, 512, 1024, 2048, 5120],
    clearCache: jest.fn(),
    storageUse: jest.fn(() => ({ keptBytes: 3 * 1024 * 1024, keptFiles: 2, cachedBytes: 1024, cachedFiles: 1 })),
    trimCache: jest.fn(async () => {}),
}));
jest.mock("../server/library-status", () => ({ useServerFolderProblem: mockStore({ problem: null }) }));
const mockClient = {
    info: jest.fn(async () => ({ version: "0.14.0", canConvertSongs: true })),
    devices: jest.fn(async () => [{ id: "me", name: "Josh's phone", current: true }]),
    scanLibrary: jest.fn(async () => ({})),
    libraryStatus: jest.fn(async () => ({ scanning: false, error: null as string | null })),
    renameCurrentDevice: jest.fn(async (name: string) => ({ name })),
};
jest.mock("../server/session", () => ({
    deviceName: () => "Pixel",
    serverClient: jest.fn(async () => mockClient),
    useSession: mockStore({ status: { kind: "none" } }),
}));
jest.mock("../peer/peer-session", () => ({ usePeerSession: mockStore({ status: null }) }));
jest.mock("../ui/EqualizerSettings", () => ({ EqualizerSettings: () => null }));
jest.mock("../ui/toast-store", () => ({ notify: jest.fn(), previewToast: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import { Alert } from "react-native";
import SettingsScreen from "../app/(tabs)/settings";
import { useCollections } from "../library/collections-store";
import { loadDeletedSongs, useDeletedSongs } from "../library/deleted-songs";
import { chooseDefaultMusicFolder, ensureFolderPermission, pickMusicFolder, useFolder } from "../library/folder";
import { refreshLibrary, rescanFolder, useLibrary } from "../library/library-store";
import { uploadFromPhone, useUploads } from "../online/upload";
import { usePeerSession } from "../peer/peer-session";
import { clearCache, storageUse, trimCache } from "../playback/song-cache";
import { leaveServer, resetLeaving, useLeaving } from "../server/leave";
import { useServerFolderProblem } from "../server/library-status";
import { serverClient, useSession } from "../server/session";
import { runSync, useSync } from "../server/sync";
import { settings, updateSettings } from "../settings";
import { usePrompt } from "../ui/prompt-store";
import { notify, previewToast } from "../ui/toast-store";

const SERVER = { host: "box", port: 22, user: "me", hostKey: "k", serverId: "s", serverName: "Home", deviceId: "d" };
const set = (store: unknown, state: object) => act(async () => (store as { setState: (s: object) => void }).setState(state));
const press = (text: string | RegExp) => fireEvent.press(screen.getByText(text));
const flush = () => act(async () => {});

beforeEach(() => {
    jest.clearAllMocks();
    updateSettings({ server: null, peer: false, musicFolder: null, songQuality: "original", cacheLimitMb: 1024, ambientAfterSeconds: 0, playerKeepAwake: false, toasts: true, toastPosition: "bottom" });
    for (const [store, state] of [
        [useSession, { status: { kind: "none" } }],
        [useLibrary, { tracks: [] }],
        [useFolder, { paths: new Map(), permission: "granted" }],
        [useCollections, { pending: 0 }],
        [useDeletedSongs, { songs: [], loaded: false }],
        [useSync, { running: false, step: null, upload: null, error: null, syncedAt: null }],
        [useLeaving, { phase: "idle" }],
        [useUploads, { progress: null, last: null }],
        [useServerFolderProblem, { problem: null }],
        [usePeerSession, { status: null }],
    ] as const) (store as unknown as { setState: (s: object, replace: boolean) => void }).setState(state, true);
});

const show = async () => {
    await render(<SettingsScreen />);
    await flush();
};

describe("on its own", () => {
    it("loads what it shows when it comes into focus, without a server to ask", async () => {
        await show();
        expect(loadDeletedSongs).toHaveBeenCalled();
        expect(ensureFolderPermission).toHaveBeenCalledWith(false);
        expect(storageUse).toHaveBeenCalled();
        expect(serverClient).not.toHaveBeenCalled();
        expect(screen.getByText("2 · 3 MB")).toBeOnTheScreen();
        expect(screen.getByText("1 · 1 KB")).toBeOnTheScreen();
    });

    it("shows the music folder, or asks for one", async () => {
        await show();
        expect(screen.getByText("Not chosen")).toBeOnTheScreen();
        // No song count without a folder (nor deleted songs before they load).
        expect(screen.getAllByText("—")).toHaveLength(2);
        await press("Choose a folder");
        expect(pickMusicFolder).toHaveBeenCalled();
        expect(rescanFolder).toHaveBeenCalled();
    });

    it("rescans nothing when no folder was picked", async () => {
        (pickMusicFolder as jest.Mock).mockResolvedValueOnce(false);
        await show();
        await press("Choose a folder");
        expect(rescanFolder).not.toHaveBeenCalled();
    });

    it("uses the phone's Music folder once allowed", async () => {
        await show();
        await press("Use Music");
        await flush();
        expect(ensureFolderPermission).toHaveBeenCalledWith(true);
        expect(chooseDefaultMusicFolder).toHaveBeenCalledWith(true);
        expect(rescanFolder).toHaveBeenCalled();
        (ensureFolderPermission as jest.Mock).mockResolvedValueOnce(false);
        jest.clearAllMocks();
        await press("Use Music");
        await flush();
        expect(chooseDefaultMusicFolder).not.toHaveBeenCalled();
    });

    it("shows a chosen folder's songs, and says when it can't see them", async () => {
        updateSettings({ musicFolder: "/storage/Music" });
        await set(useFolder, { paths: new Map([["a", "x"], ["b", "y"]]), permission: "denied" });
        await show();
        expect(screen.getByText("/storage/Music")).toBeOnTheScreen();
        expect(screen.getByText("Change")).toBeOnTheScreen();
        expect(screen.queryByText("Use Music")).toBeNull();
        expect(screen.getByText(/allow “Music and audio”/)).toBeOnTheScreen();
    });

    it("counts the library, waiting changes and deleted songs", async () => {
        await set(useLibrary, { tracks: [{}, {}, {}] });
        await set(useCollections, { pending: 1 });
        await set(useDeletedSongs, { songs: [{}, {}], loaded: true });
        await show();
        expect(screen.getByText("3 songs")).toBeOnTheScreen();
        expect(screen.getByText("1 change")).toBeOnTheScreen();
        expect(screen.getByText("2")).toBeOnTheScreen();
        await set(useCollections, { pending: 4 });
        expect(screen.getByText("4 changes")).toBeOnTheScreen();
        await press("Deleted songs");
        expect(router.push).toHaveBeenCalledWith("/deleted");
    });

    it("rescans the folder", async () => {
        await show();
        await press("Rescan the library");
        expect(refreshLibrary).toHaveBeenCalled();
    });

    it("offers to join a server, or to sync with a computer", async () => {
        await show();
        await press("Join a server");
        expect(router.push).toHaveBeenCalledWith("/setup");
        expect(screen.getByText("Set up")).toBeOnTheScreen();
        await press("Sync with your computer");
        expect(router.push).toHaveBeenCalledWith("/peer");
        expect(screen.queryByText("This phone")).toBeNull();
    });

    it("can't join a server while syncing with devices directly", async () => {
        updateSettings({ peer: true });
        await set(usePeerSession, { status: { devices: [{ thisDevice: true, online: true }, { thisDevice: false, online: true }, { thisDevice: false, online: false }] } });
        await show();
        expect(screen.getByText("Syncing with your devices")).toBeOnTheScreen();
        expect(screen.getByText("1 online")).toBeOnTheScreen();
        expect(screen.getByText(/move the library to it from the computer/)).toBeOnTheScreen();
        await press("Join a server");
        expect(router.push).not.toHaveBeenCalled();
        await set(usePeerSession, { status: { devices: [] } });
        expect(screen.getByText("None online")).toBeOnTheScreen();
    });

    it("adds music from Spotify, downloads or files", async () => {
        await show();
        await press("Import from Spotify");
        expect(router.push).toHaveBeenCalledWith("/spotify");
        await press("Downloads");
        expect(router.push).toHaveBeenCalledWith("/downloads");
        await press("Add songs from your files");
        expect(uploadFromPhone).toHaveBeenCalled();
    });

    it("shows an upload under way, and what the last one did", async () => {
        await set(useUploads, { progress: { done: 1, total: 5, current: "song.mp3" }, last: null });
        await show();
        expect(screen.getByText("2 of 5")).toBeOnTheScreen();
        expect(screen.getByText("Sending “song.mp3”…")).toBeOnTheScreen();
        await press("Add songs from your files");
        expect(uploadFromPhone).not.toHaveBeenCalled();
        await set(useUploads, { progress: null, last: "Added 5 songs." });
        expect(screen.getByText("Added 5 songs.")).toBeOnTheScreen();
    });
});

describe("the player, messages and storage settings", () => {
    it("keeps the screen on and hides the controls after a while", async () => {
        await show();
        await fireEvent(screen.getAllByRole("switch")[0], "valueChange", true);
        expect(settings().playerKeepAwake).toBe(true);
        await press("After 30 s");
        expect(settings().ambientAfterSeconds).toBe(30);
        await press("After 1 min");
        expect(settings().ambientAfterSeconds).toBe(60);
        await press("Never");
        expect(settings().ambientAfterSeconds).toBe(0);
    });

    it("turns messages off, moves them and shows an example", async () => {
        await show();
        await fireEvent(screen.getAllByRole("switch")[1], "valueChange", false);
        expect(settings().toasts).toBe(false);
        await press("Top");
        expect(settings().toastPosition).toBe("top");
        await press("Show an example");
        expect(previewToast).toHaveBeenCalled();
    });

    it("sets the cache size, trimming it, and clears it", async () => {
        await show();
        await press("5 GB");
        expect(settings().cacheLimitMb).toBe(5120);
        expect(trimCache).toHaveBeenCalled();
        await press("256 MB");
        expect(settings().cacheLimitMb).toBe(256);
        await press("Clear cache");
        expect(clearCache).toHaveBeenCalled();
    });
});

describe("with a server", () => {
    beforeEach(() => updateSettings({ server: SERVER }));
    const online = () => set(useSession, { status: { kind: "online" } });

    it("shows the server, its version and this phone's name there", async () => {
        await online();
        await show();
        expect(screen.getByText("Home")).toBeOnTheScreen();
        expect(screen.getByText("me@box")).toBeOnTheScreen();
        expect(screen.getByText("v0.14.0")).toBeOnTheScreen();
        expect(screen.getByText("Connected")).toBeOnTheScreen();
        expect(screen.getByText("Josh's phone")).toBeOnTheScreen();
        expect(screen.getByText("Upload songs from this phone")).toBeOnTheScreen();
        expect(screen.getByText(/uploaded to it, keeping their folders/)).toBeOnTheScreen();
        expect(screen.getByText("Off")).toBeOnTheScreen();
    });

    it("keeps the phone's own name when the server can't be asked", async () => {
        mockClient.devices.mockRejectedValueOnce(new Error("offline"));
        mockClient.info.mockRejectedValueOnce(new Error("offline"));
        await show();
        expect(screen.getByText("Pixel")).toBeOnTheScreen();
        expect(screen.queryByText(/^v\d/)).toBeNull();
    });

    it("keeps the phone's own name when the server doesn't list it", async () => {
        mockClient.devices.mockResolvedValueOnce([{ id: "x", name: "Other", current: false }]);
        await show();
        expect(screen.getByText("Pixel")).toBeOnTheScreen();
    });

    it.each([
        [{ kind: "connecting", step: "Pairing…" }, "Pairing…"],
        [{ kind: "offline", message: "No route" }, "Offline: No route"],
        [{ kind: "none" }, "Not joined"],
    ])("words the connection: %j", async (status, text) => {
        await set(useSession, { status });
        await show();
        expect(screen.getByText(text)).toBeOnTheScreen();
        // Offline: nothing that needs the server.
        await press("Rescan the library");
        expect(rescanFolder).not.toHaveBeenCalled();
        await press("Upload songs from this phone");
        expect(uploadFromPhone).not.toHaveBeenCalled();
        expect(screen.queryByText("Sync now")).toBeNull();
    });

    it("warns when the server's music folder dropped out", async () => {
        await set(useServerFolderProblem, { problem: "The music folder can't be read." });
        await show();
        expect(screen.getByText(/The music folder can't be read. If the songs don't come back/)).toBeOnTheScreen();
    });

    it("rescans the folder and the server, waiting for the server's scan", async () => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] });
        let polls = 0;
        mockClient.libraryStatus.mockImplementation(async () => ({ scanning: ++polls < 3, error: polls >= 3 ? "disk full" : null }));
        await online();
        await show();
        await press("Rescan the library");
        for (let i = 0; i < 3; i++) await act(async () => jest.advanceTimersByTime(1000));
        expect(rescanFolder).toHaveBeenCalled();
        expect(mockClient.scanLibrary).toHaveBeenCalled();
        expect(polls).toBe(3);
        expect(notify).toHaveBeenCalledWith("The scan failed: disk full");
        expect(refreshLibrary).toHaveBeenCalled();
        jest.useRealTimers();
        mockClient.libraryStatus.mockImplementation(async () => ({ scanning: false, error: null }));
    });

    it("says when the server can't be reached to scan", async () => {
        mockClient.scanLibrary.mockRejectedValueOnce(new Error("down"));
        await online();
        await show();
        await press("Rescan the library");
        await flush();
        expect(notify).toHaveBeenCalledWith("Couldn't scan: the server can't be reached.");
        expect(refreshLibrary).not.toHaveBeenCalled();
    });

    it("shows a sync under way, a failed one and when it last synced, and syncs on demand", async () => {
        await online();
        await set(useSync, { running: true, step: "Sending playlists", upload: null });
        await show();
        expect(screen.getByText("Sending playlists")).toBeOnTheScreen();
        await set(useSync, { running: true, step: null, upload: { done: 2, total: 9 } });
        expect(screen.getByText("Uploading 2 of 9")).toBeOnTheScreen();
        await set(useSync, { running: true, step: null, upload: null });
        expect(screen.getByText("…")).toBeOnTheScreen();
        await set(useSync, { running: false, error: "timeout", syncedAt: Date.UTC(2026, 0, 1, 12) });
        expect(screen.getByText("Sync failed: timeout")).toBeOnTheScreen();
        expect(screen.getByText("Synced")).toBeOnTheScreen();
        await press("Sync now");
        expect(runSync).toHaveBeenCalled();
    });

    it("picks the song quality, saying when the server can't make smaller copies", async () => {
        mockClient.info.mockResolvedValueOnce({ version: "0.13.0", canConvertSongs: false });
        await show();
        expect(screen.getByText(/Smaller: songs come at 128 kbps/)).toBeOnTheScreen();
        await press("Smaller");
        expect(settings().songQuality).toBe("small");
        expect(screen.getByText(/install ffmpeg/)).toBeOnTheScreen();
        await press("Original");
        expect(settings().songQuality).toBe("original");
    });

    it("renames this phone on the server", async () => {
        await online();
        await show();
        await press("Rename");
        expect(usePrompt.getState()).toMatchObject({ title: "Rename this phone", value: "Josh's phone" });
        await act(async () => usePrompt.getState().onSubmit!("Work phone"));
        expect(mockClient.renameCurrentDevice).toHaveBeenCalledWith("Work phone");
        expect(screen.getByText("Work phone")).toBeOnTheScreen();
        mockClient.renameCurrentDevice.mockRejectedValueOnce(new Error("down"));
        await act(async () => usePrompt.getState().onSubmit!("Nope"));
        expect(notify).toHaveBeenCalledWith("Couldn't rename: the server can't be reached.");
        expect(screen.getByText("Work phone")).toBeOnTheScreen();
    });

    describe("leaving", () => {
        const alert = () => jest.spyOn(Alert, "alert").mockImplementation(() => {});
        const choose = async (spy: jest.SpyInstance, text: string) => {
            const buttons = spy.mock.calls[0][2] as { text: string; onPress?: () => void }[];
            await act(async () => buttons.find(b => b.text === text)!.onPress!());
        };

        it("asks first, then leaves, just or copying back", async () => {
            const spy = alert();
            await show();
            await press("Leave this server");
            expect(spy.mock.calls[0][0]).toBe("Leave the server?");
            await choose(spy, "Just leave");
            expect(leaveServer).toHaveBeenCalledWith("leave");
            expect(notify).toHaveBeenCalledWith("Left the server. This phone plays its own music again.");
            await choose(spy, "Copy back first");
            expect(leaveServer).toHaveBeenCalledWith("copyBack");
            spy.mockRestore();
        });

        it("says nothing when leaving didn't happen", async () => {
            const spy = alert();
            (leaveServer as jest.Mock).mockResolvedValueOnce(false);
            await show();
            await press("Leave this server");
            await choose(spy, "Just leave");
            expect(notify).not.toHaveBeenCalled();
            spy.mockRestore();
        });

        it("shows its progress, and an error to dismiss", async () => {
            await set(useLeaving, { phase: "working", step: "Copying songs", progress: { done: 3, total: 10 } });
            await show();
            expect(screen.getByText("Copying songs")).toBeOnTheScreen();
            expect(screen.getByText("3 of 10")).toBeOnTheScreen();
            expect(screen.queryByText("Leave this server")).toBeNull();
            await set(useLeaving, { phase: "working", step: "Saying goodbye", progress: null });
            expect(screen.getByText("Saying goodbye")).toBeOnTheScreen();
            await set(useLeaving, { phase: "error", message: "Couldn't copy: disk full" });
            await press("Couldn't copy: disk full");
            expect(resetLeaving).toHaveBeenCalled();
        });
    });
});
