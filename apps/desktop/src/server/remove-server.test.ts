import { saveOutbox, loadOutbox } from "@music/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings, mergeSettings } from "../settings";
import { resetStore } from "../test/fixtures";
import { emitEvent, invokeCalls, onInvoke } from "../test/tauri";
import { forgetServerData, removeServer, resetRemoval, useRemovalStore } from "./remove-server";
import { useOfflineStore } from "./offline-playlists";

const client = {
    library: vi.fn(),
    collections: vi.fn(),
    deletedSongs: vi.fn(),
    removeDevice: vi.fn(),
    retire: vi.fn(),
};
let connected = true;
const forgetServer = vi.fn(async () => {});
vi.mock("./server-session", () => ({
    serverClient: async () => client,
    isConnected: () => connected,
    forgetServer: () => forgetServer(),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
let libraryDoc: string | null = null;
vi.mock("../user-library/session", () => ({
    LOCAL_USER_ID: "local",
    createUserLibraryStore: () => ({}),
    userLibraryFile: { read: async () => libraryDoc, write: async (_: string, contents: string) => void (libraryDoc = contents) },
}));

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "n", deviceId: "dev" };

beforeEach(() => {
    connected = true;
    libraryDoc = null;
    resetStore(useRemovalStore);
    mergeSettings({ server, musicFolder: "/m", downloadedPlaylists: ["p"] });
    client.library.mockReset().mockResolvedValue({ tracks: [{ id: "a", uri: "A/a.mp3", title: "a", sourceId: "server" }] });
    client.collections.mockReset().mockResolvedValue({ playlists: [], likes: [{ trackId: "a", likedAt: "x" }] });
    client.deletedSongs.mockReset().mockResolvedValue([{ id: "d", title: "D", uri: "D/d.mp3", sourceId: "server", deletedAt: "y", inTrash: true }]);
    client.removeDevice.mockReset().mockResolvedValue(undefined);
    client.retire.mockReset().mockResolvedValue(undefined);
    forgetServer.mockClear();
    onInvoke("server_copy_back", { copied: 1, skipped: 0, failed: 0 });
    onInvoke("ssh_remove", null);
    onInvoke("server_cache_clear_all", null);
});

afterEach(() => mergeSettings({ server: null }));

describe("forgetServerData", () => {
    it("clears everything kept for the server, then forgets it", async () => {
        saveOutbox("srv", [{ kind: "setLiked", trackId: "a", liked: true }]);
        localStorage.setItem("music-server-collections-srv", "{}");
        localStorage.setItem("music-collections-copied-srv", "1");
        useOfflineStore.setState({ downloaded: new Set(["p"]) });
        onInvoke("server_cache_clear_all", () => Promise.reject("busy"));
        await forgetServerData("srv");
        expect(loadOutbox("srv")).toEqual([]);
        expect(localStorage.getItem("music-server-collections-srv")).toBeNull();
        expect(localStorage.getItem("music-collections-copied-srv")).toBeNull();
        expect(loadSettings().downloadedPlaylists).toEqual([]);
        expect(useOfflineStore.getState().downloaded.size).toBe(0);
        expect(forgetServer).toHaveBeenCalled();
    });
});

describe("removeServer", () => {
    it("does nothing without a server", async () => {
        mergeSettings({ server: null });
        expect(await removeServer("wipe")).toBe(false);
    });

    it.each(["copyBack", "wipe"] as const)("needs the connection to %s", async choice => {
        connected = false;
        expect(await removeServer(choice)).toBe(false);
        expect(useRemovalStore.getState()).toMatchObject({ phase: "error", message: expect.stringContaining("Connect to the server first") });
        resetRemoval();
        expect(useRemovalStore.getState()).toMatchObject({ phase: "idle" });
    });

    it("copies everything back, then wipes the server", async () => {
        localStorage.setItem("music-deleted-songs", JSON.stringify([{ id: "d" }, { id: "old" }]));
        client.deletedSongs.mockResolvedValue([
            { id: "d", title: "D", uri: "D/d.mp3", sourceId: "server", deletedAt: "y", inTrash: true },
            { id: "e", title: "E", uri: "E/e.mp3", sourceId: "server", deletedAt: "z", inTrash: false },
        ]);
        const steps: string[] = [];
        useRemovalStore.subscribe(state => state.phase === "working" && steps.push(`${state.step} ${JSON.stringify(state.progress)}`));
        onInvoke("server_copy_back", async () => {
            emitEvent("copyback:progress", { done: 1, total: 1 });
            return { copied: 1, skipped: 0, failed: 0 };
        });
        expect(await removeServer("copyBack")).toBe(true);
        expect(invokeCalls("server_copy_back")).toEqual([{ folder: "/m", files: [{ id: "a", relativePath: "A/a.mp3" }] }]);
        expect(JSON.parse(libraryDoc!).likedTracks).toEqual([{ trackId: "a", likedAt: "x" }]);
        const deleted = JSON.parse(localStorage.getItem("music-deleted-songs")!);
        expect(deleted.map((s: { id: string }) => s.id)).toEqual(["d", "old", "e"]);
        expect(deleted[2]).toEqual({ id: "e", title: "E", uri: "/m/E/e.mp3", sourceId: "local", deletedAt: "z" });
        expect(client.retire).toHaveBeenCalled();
        expect(invokeCalls("ssh_remove")).toEqual([{ mode: "wipe" }]);
        expect(steps).toEqual([
            'Copying songs to this device… {"done":0,"total":1}',
            'Copying songs to this device… {"done":1,"total":1}',
            "Copying playlists and likes… null",
            "Removing everything from the server… null",
            "Finishing… null",
        ]);
        expect(useRemovalStore.getState()).toMatchObject({ phase: "idle" });
        expect(forgetServer).toHaveBeenCalled();
    });

    it("makes a music folder when there is none", async () => {
        mergeSettings({ musicFolder: null });
        onInvoke("default_music_folder", "/home/me/Music");
        expect(await removeServer("copyBack")).toBe(true);
        expect(loadSettings().musicFolder).toBe("/home/me/Music");
    });

    it("stops before removing anything when songs couldn't be copied", async () => {
        onInvoke("server_copy_back", { copied: 0, skipped: 0, failed: 2 });
        expect(await removeServer("copyBack")).toBe(false);
        expect(useRemovalStore.getState()).toMatchObject({ phase: "error", message: expect.stringContaining("2 song(s) couldn't be copied") });
        expect(invokeCalls("ssh_remove")).toEqual([]);
    });

    it("wipes even when the retire warning fails", async () => {
        client.retire.mockRejectedValue("x");
        expect(await removeServer("wipe")).toBe(true);
        expect(invokeCalls("ssh_remove")).toEqual([{ mode: "wipe" }]);
    });

    it("leaves the server for other devices", async () => {
        client.removeDevice.mockRejectedValue("already gone");
        expect(await removeServer("leave")).toBe(true);
        expect(client.removeDevice).toHaveBeenCalledWith("dev");
        expect(invokeCalls("ssh_remove")).toEqual([{ mode: "leave" }]);
    });

    it("leaves offline without telling the server", async () => {
        connected = false;
        expect(await removeServer("leave")).toBe(true);
        expect(client.removeDevice).not.toHaveBeenCalled();
        expect(invokeCalls("ssh_remove")).toEqual([]);
        expect(forgetServer).toHaveBeenCalled();
    });

    it("reports a failed removal", async () => {
        onInvoke("ssh_remove", () => Promise.reject(new Error("permission denied")));
        expect(await removeServer("wipe")).toBe(false);
        expect(useRemovalStore.getState()).toMatchObject({ phase: "error", message: "permission denied" });
    });
});
