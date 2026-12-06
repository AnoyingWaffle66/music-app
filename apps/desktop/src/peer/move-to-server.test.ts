import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { useToastStore } from "../stores/ui-store";
import { sessionMock } from "../test/session-mock";
import { invokeCalls, onInvoke } from "../test/tauri";
import { moveToServer } from "./move-to-server";
import { desktopPeerLibrary } from "./peer-library";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);
const peer = vi.hoisted(() => ({ keepPeerLibraryHere: vi.fn(async () => {}), refreshPeerStatus: vi.fn(async () => {}), watchMove: vi.fn() }));
vi.mock("./peer-session", () => peer);
const switchDeleted = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../stores/deleted-songs-store", async importOriginal => ({
    ...(await importOriginal<typeof import("../stores/deleted-songs-store")>()),
    switchDeletedSongsToCurrentMode: switchDeleted,
}));

const server = { host: "nas", port: 22, user: "u", hostKey: "k", serverId: "srv", serverName: "n", deviceId: "d" };
const toasts = () => useToastStore.getState().toasts.map(t => t.message);
const document = { playlists: [], likedTracks: [], deletedSongs: [{ id: "x" }] };

beforeEach(() => {
    sessionMock.reset();
    Object.values(peer).forEach(f => f.mockClear());
    onInvoke("peer_document", document);
    onInvoke("peer_set_pull_folder", undefined);
    onInvoke("peer_record_moved", undefined);
    sessionMock.module.setUpServer.mockImplementation(async () => {
        mergeSettings({ server });
        return true;
    });
    sessionMock.state.client = { importDeletedSongs: vi.fn(async () => {}) };
});

describe("moveToServer", () => {
    it("hands the library to the server and tells the other devices", async () => {
        localStorage.setItem("music-peer-handled", "[1]");
        expect(await moveToServer("nas", "u", "pw", 22)).toBe(true);
        expect(peer.keepPeerLibraryHere).toHaveBeenCalledWith(document);
        expect(sessionMock.module.setUpServer).toHaveBeenCalledWith("nas", "u", "pw", 22, { fromPeerSync: true });
        expect(sessionMock.state.client.importDeletedSongs).toHaveBeenCalledWith([{ id: "x" }]);
        expect(invokeCalls("peer_record_moved")).toEqual([{ serverId: "srv", host: "nas" }]);
        expect(peer.watchMove).toHaveBeenCalled();
        expect(switchDeleted).toHaveBeenCalled();
        expect(toasts()[0]).toContain("Moved to the server");
        mergeSettings({ server: null });
    });

    it("stops when the server setup fails", async () => {
        sessionMock.module.setUpServer.mockResolvedValueOnce(false);
        expect(await moveToServer("nas", "u", "pw", 22)).toBe(false);
        sessionMock.module.setUpServer.mockResolvedValueOnce(true);
        expect(await moveToServer("nas", "u", "pw", 22)).toBe(false);
        expect(invokeCalls("peer_record_moved")).toEqual([]);
    });

    it("carries on past an unsent deleted list or an unrecorded move", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const shown: string[] = [];
        const stop = useToastStore.subscribe(state => shown.push(...state.toasts.map(t => t.message)));
        sessionMock.state.client.importDeletedSongs.mockRejectedValueOnce(new Error("too big"));
        onInvoke("peer_record_moved", () => Promise.reject("x"));
        onInvoke("peer_set_pull_folder", () => Promise.reject("x"));
        expect(await moveToServer("nas", "u", "pw", 22)).toBe(true);
        expect(shown).toContain("The deleted songs list didn't reach the server: too big");
        expect(warn).toHaveBeenCalled();
        stop();
        warn.mockRestore();
        mergeSettings({ server: null });
    });

    // Known bug, see docs/test-findings.md: the warning is replaced by the
    // success toast in the same moment, so the person never sees it.
    it.fails("leaves the deleted-list warning on screen", async () => {
        sessionMock.state.client.importDeletedSongs.mockRejectedValueOnce(new Error("too big"));
        await moveToServer("nas", "u", "pw", 22);
        mergeSettings({ server: null });
        expect(toasts()).toContain("The deleted songs list didn't reach the server: too big");
    });

    it("skips an empty deleted list", async () => {
        onInvoke("peer_document", { ...document, deletedSongs: [] });
        await moveToServer("nas", "u", "pw", 22);
        expect(sessionMock.state.client.importDeletedSongs).not.toHaveBeenCalled();
        mergeSettings({ server: null });
    });
});

describe("desktopPeerLibrary", () => {
    it("runs commands through the backend", async () => {
        onInvoke("peer_run", "ok");
        expect(await desktopPeerLibrary.run({ type: "x" } as never)).toBe("ok");
        expect(await desktopPeerLibrary.document()).toEqual(document);
    });
});
