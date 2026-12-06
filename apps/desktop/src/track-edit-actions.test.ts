import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { artworkVersion } from "./components/cover-art/CoverArt";
import { PlaybackControllerDesktop } from "./playback-controller";
import { useDeletedSongsStore } from "./stores/deleted-songs-store";
import { useLibraryStore } from "./stores/library-store";
import { useDialogStore, useToastStore } from "./stores/ui-store";
import { answer, nextDialog } from "./test/dialogs";
import { flush, resetStore, track } from "./test/fixtures";
import { sessionMock } from "./test/session-mock";
import { dialogOpen, emitEvent, invokeCalls, onInvoke } from "./test/tauri";
import {
    applyRedownloadUpdate,
    applyServerCoverChange,
    applyServerRedownloadDone,
    cancelRedownload,
    changeCoverFromFile,
    changeCoverFromUrl,
    coverMenuItems,
    deleteMenuItem,
    deleteTrack,
    isRedownloading,
    redownloadMenuItem,
    redownloadTrack,
    setUpTrackEditing,
    trashDeletedElsewhere,
    useRedownloadStore,
} from "./track-edit-actions";

vi.mock("./server/server-session", async () => (await import("./test/session-mock")).sessionMock.module);
const replaceTrackId = vi.fn(async () => {});
vi.mock("./stores/collections-store", () => ({
    replaceTrackId: (...args: unknown[]) => replaceTrackId(...(args as [])),
}));

const local = track({ id: "l", title: "Local", uri: "/m/l.mp3" });
const m4a = track({ id: "m", title: "M4A", uri: "/m/m.m4a" });
const remote = track({ id: "s", title: "Remote", uri: "musicserver:s.mp3" });

const toast = () => useToastStore.getState().toasts[0]?.message;
let cleanup: (() => void) | null = null;

beforeEach(() => {
    sessionMock.reset();
    resetStore(useLibraryStore);
    useLibraryStore.setState({ musicFolder: "/m" });
    useLibraryStore.getState().addTracks([local, m4a, remote]);
    useRedownloadStore.setState({ jobs: {} });
    useDialogStore.setState({ dialog: null });
    useToastStore.setState({ toasts: [] });
    useDeletedSongsStore.setState({ songs: [], byId: new Map(), source: "local" });
    replaceTrackId.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.restoreAllMocks();
});

describe("covers", () => {
    it("changes a local song's cover from a file, keeping its id", async () => {
        dialogOpen.mockResolvedValue("/pics/cover.jpg");
        onInvoke("set_track_cover", { track: { ...local, id: "rescanned", title: "Local" }, artworkPath: "/cache/l.jpg" });
        const version = artworkVersion(local.uri);
        await changeCoverFromFile(local);
        expect(invokeCalls("set_track_cover")).toEqual([{ path: local.uri, source: { kind: "file", path: "/pics/cover.jpg" } }]);
        expect(useLibraryStore.getState().byId.get("l")).toBeDefined();
        expect(useLibraryStore.getState().byId.has("rescanned")).toBe(false);
        expect(artworkVersion(local.uri)).toBe(version + 1);
        expect(toast()).toBe("Cover updated");
    });

    it("does nothing when no file is picked", async () => {
        dialogOpen.mockResolvedValueOnce(null).mockResolvedValueOnce(["/a", "/b"]);
        await changeCoverFromFile(local);
        await changeCoverFromFile(local);
        expect(invokeCalls("set_track_cover")).toEqual([]);
    });

    it("changes a cover from a link, accepting only image links", async () => {
        onInvoke("set_track_cover", { track: local, artworkPath: null });
        const changing = changeCoverFromUrl(local);
        const dialog = await nextDialog();
        if (dialog.type !== "prompt") throw new Error();
        expect(dialog.isValid!("https://x/y.png")).toBe(true);
        expect(dialog.isValid!("not a link")).toBe(false);
        await answer("https://x/y.png");
        await changing;
        expect(invokeCalls("set_track_cover")[0]).toMatchObject({ source: { kind: "url", url: "https://x/y.png" } });

        const cancelled = changeCoverFromUrl(local);
        await answer(null);
        await cancelled;
        expect(invokeCalls("set_track_cover")).toHaveLength(1);
    });

    it("reports a failed cover change", async () => {
        dialogOpen.mockResolvedValue("/pics/cover.jpg");
        onInvoke("set_track_cover", () => Promise.reject("not an image"));
        await changeCoverFromFile(local);
        expect(toast()).toBe("Couldn't change the cover: not an image");
    });

    it("changes a server song's cover on the server", async () => {
        dialogOpen.mockResolvedValue("/pics/cover.jpg");
        onInvoke("server_set_cover", { track: { ...remote, uri: "A/s.mp3" }, artworkPath: "/cache/s.jpg" });
        await changeCoverFromFile(remote);
        expect(invokeCalls("server_set_cover")).toEqual([{ trackId: "s", source: { kind: "file", path: "/pics/cover.jpg" } }]);
        expect(useLibraryStore.getState().byId.get("s")?.uri).toBe("musicserver:s.mp3");
        expect(toast()).toBe("Cover updated");

        onInvoke("server_set_cover", { track: { ...remote, uri: "A/s.mp3" }, artworkPath: null });
        await changeCoverFromFile(remote);
        onInvoke("server_set_cover", () => Promise.reject("offline"));
        await changeCoverFromFile(remote);
        expect(toast()).toBe("Couldn't change the cover: offline");
    });

    it("waits for a re-download to finish", async () => {
        useRedownloadStore.setState({ jobs: { l: { trackId: "l", title: "Local", phase: "downloading", progress: null } } });
        dialogOpen.mockResolvedValue("/pics/cover.jpg");
        await changeCoverFromFile(local);
        expect(toast()).toBe("Wait for the re-download to finish first");
    });

    it("offers cover entries, disabled while busy or offline", () => {
        const [file, link] = coverMenuItems(local);
        expect([file.disabled, link.disabled]).toEqual([false, false]);
        useLibraryStore.setState({ offline: true });
        expect(coverMenuItems(remote).every(item => item.disabled)).toBe(true);
        expect(coverMenuItems(local).every(item => !item.disabled)).toBe(true);
        dialogOpen.mockResolvedValue(null);
        file.onSelect();
        link.onSelect();
    });

    it("forgets a server cover changed on another device", async () => {
        onInvoke("server_artwork_forget", null);
        const version = artworkVersion(remote.uri);
        await applyServerCoverChange("s");
        await applyServerCoverChange("unknown");
        expect(invokeCalls("server_artwork_forget")).toEqual([{ trackId: "s" }, { trackId: "unknown" }]);
        expect(artworkVersion(remote.uri)).toBe(version + 1);
    });
});

describe("re-downloading a local song", () => {
    async function start(song = local, link: string | null = "https://youtu.be/x", convert: boolean | null = true) {
        const running = redownloadTrack(song);
        const prompt = await answer(link);
        if (link && convert !== null && !/\.m4a$/.test(song.uri)) await answer(convert);
        await running;
        return prompt;
    }

    it("downloads, replaces the file and updates playlists when it moved", async () => {
        onInvoke("redownload_prepare", async () => {
            expect(isRedownloading("l")).toBe(true);
            emitEvent("redownload:update", { trackId: "l", state: "downloading", progress: 0.5 });
        });
        const moved = { ...local, id: "l2", uri: "/m/l.m4a" };
        onInvoke("redownload_commit", { track: moved, oldId: "l" });
        cleanup = setUpTrackEditing(new PlaybackControllerDesktop());
        await flush();
        const prompt = await start();
        if (prompt.type !== "prompt") throw new Error();
        expect(prompt.isValid!("https://www.youtube.com/watch?v=1")).toBe(true);
        expect(prompt.isValid!("https://vimeo.com/1")).toBe(false);
        expect(invokeCalls("redownload_prepare")).toEqual([{ trackId: "l", path: local.uri, url: "https://youtu.be/x", musicFolder: "/m" }]);
        expect(useLibraryStore.getState().byId.has("l")).toBe(false);
        expect(useLibraryStore.getState().byId.get("l2")).toEqual(moved);
        expect(replaceTrackId).toHaveBeenCalledWith("l", "l2");
        expect(toast()).toBe("Re-downloaded “Local”");
        expect(isRedownloading("l")).toBe(false);
    });

    it("skips the format question for an m4a and keeps the id", async () => {
        onInvoke("redownload_prepare", null);
        onInvoke("redownload_commit", { track: m4a, oldId: "m" });
        await start(m4a);
        expect(replaceTrackId).not.toHaveBeenCalled();
    });

    it("stops when the link or the format change is declined", async () => {
        await start(local, null);
        await start(local, "https://youtu.be/x", false);
        expect(invokeCalls("redownload_prepare")).toEqual([]);
    });

    it("needs a music folder and isn't started twice", async () => {
        useLibraryStore.setState({ musicFolder: null });
        await redownloadTrack(local);
        useLibraryStore.setState({ musicFolder: "/m" });
        useRedownloadStore.setState({ jobs: { l: { trackId: "l", title: "x", phase: "preparing", progress: null } } });
        await redownloadTrack(local);
        expect(useDialogStore.getState().dialog).toBeNull();
    });

    it("doesn't start if another one began while asking", async () => {
        const running = redownloadTrack(m4a);
        await nextDialog();
        useRedownloadStore.setState({ jobs: { m: { trackId: "m", title: "x", phase: "preparing", progress: null } } });
        await answer("https://youtu.be/x");
        await running;
        expect(invokeCalls("redownload_prepare")).toEqual([]);
    });

    it("reports a failed or cancelled download", async () => {
        onInvoke("redownload_prepare", () => Promise.reject({ kind: "network", message: "lost" }));
        await start(m4a);
        expect(toast()).toBe("Couldn't re-download “M4A”: lost");
        onInvoke("redownload_prepare", () => Promise.reject({ kind: "cancelled" }));
        await start(m4a);
        expect(toast()).toBe("Re-download of “M4A” cancelled");
        expect(isRedownloading("m")).toBe(false);
    });

    it("reports a failed replace and cancels the download", async () => {
        onInvoke("redownload_prepare", null);
        onInvoke("redownload_commit", () => Promise.reject({ kind: "io", message: "locked" }));
        onInvoke("cancel_redownload", () => Promise.reject("x"));
        await start(m4a);
        expect(toast()).toBe("Couldn't replace “M4A”: locked");
        expect(invokeCalls("cancel_redownload")).toEqual([{ trackId: "m" }]);
    });

    it("tracks progress phases", () => {
        useRedownloadStore.setState({ jobs: { l: { trackId: "l", title: "x", phase: "downloading", progress: 0.3 } } });
        applyRedownloadUpdate({ trackId: "l", state: "preparing" });
        expect(useRedownloadStore.getState().jobs.l).toMatchObject({ phase: "preparing", progress: null });
        applyRedownloadUpdate({ trackId: "l", state: "downloading" });
        expect(useRedownloadStore.getState().jobs.l.progress).toBeNull();
        applyRedownloadUpdate({ trackId: "l", state: "tagging" });
        expect(useRedownloadStore.getState().jobs.l).toMatchObject({ phase: "replacing", progress: 1 });
        applyRedownloadUpdate({ trackId: "zz", state: "downloading", progress: 1 });
        applyRedownloadUpdate({ trackId: "l", state: "failed" });
        applyRedownloadUpdate({ trackId: "l", state: "unknown" });
        expect(useRedownloadStore.getState().jobs.zz).toBeUndefined();
    });

    it("cancels a local re-download, logging a failure", async () => {
        onInvoke("cancel_redownload", () => Promise.reject("x"));
        cancelRedownload(local);
        await flush();
        expect(console.error).toHaveBeenCalled();
    });
});

describe("re-downloading a server song", () => {
    beforeEach(() => {
        sessionMock.state.client = { redownload: vi.fn(async () => {}), cancelRedownload: vi.fn(async () => true) };
    });

    async function start() {
        const running = redownloadTrack(remote);
        await answer("https://youtu.be/x");
        await answer(true);
        await vi.waitFor(() => expect(sessionMock.state.client.redownload).toHaveBeenCalled());
        // Wrapped: an async function returning the promise would wait for it.
        return { running };
    }

    it("waits for the server's result and swaps the song in", async () => {
        const { running } = await start();
        await applyServerRedownloadDone("s", { ...remote, id: "s2", uri: "A/s.m4a" });
        await running;
        expect(useLibraryStore.getState().byId.has("s")).toBe(false);
        expect(useLibraryStore.getState().byId.get("s2")?.uri).toBe("musicserver:s2.m4a");
        expect(toast()).toBe("Re-downloaded “Remote”");
    });

    it("reports a failure or cancellation from the server", async () => {
        let { running } = await start();
        applyRedownloadUpdate({ trackId: "s", state: "failed", error: { kind: "x", message: "no video" } });
        await running;
        expect(toast()).toBe("Couldn't re-download “Remote”: no video");

        ({ running } = await start());
        applyRedownloadUpdate({ trackId: "s", state: "cancelled" });
        await running;
        expect(toast()).toBe("Re-download of “Remote” cancelled");

        sessionMock.state.client.redownload.mockRejectedValueOnce(new Error("offline"));
        running = redownloadTrack(remote);
        await answer("https://youtu.be/x");
        await answer(true);
        await running;
        expect(toast()).toBe("Couldn't re-download “Remote”: offline");
    });

    it("swaps in another device's re-download", async () => {
        await applyServerRedownloadDone("s", { ...remote, id: "s3", uri: "B/s.m4a" });
        expect(useLibraryStore.getState().byId.get("s3")?.uri).toBe("musicserver:s3.m4a");
    });

    it("cancels on the server, logging a failure", async () => {
        cancelRedownload(remote);
        await flush();
        expect(sessionMock.state.client.cancelRedownload).toHaveBeenCalledWith("s");
        sessionMock.state.client.cancelRedownload.mockRejectedValueOnce("x");
        cancelRedownload(remote);
        await flush();
        expect(console.error).toHaveBeenCalled();
    });
});

describe("redownloadMenuItem", () => {
    it("offers re-download, or cancel while one runs", () => {
        expect(redownloadMenuItem(local)).toMatchObject({ label: "Re-download from YouTube…", disabled: false });
        useLibraryStore.setState({ musicFolder: null, offline: true });
        expect(redownloadMenuItem(local).disabled).toBe(true);
        expect(redownloadMenuItem(remote).disabled).toBe(true);
        useRedownloadStore.setState({ jobs: { l: { trackId: "l", title: "x", phase: "replacing", progress: 1 } } });
        expect(redownloadMenuItem(local)).toMatchObject({ label: "Cancel re-download", disabled: true });
        onInvoke("cancel_redownload", null);
        redownloadMenuItem(local).onSelect();
        expect(invokeCalls("cancel_redownload")).toEqual([{ trackId: "l" }]);
        useRedownloadStore.setState({ jobs: {} });
        useLibraryStore.setState({ musicFolder: null });
        redownloadMenuItem(local).onSelect(); // no folder: nothing happens
    });
});

describe("deleting", () => {
    it("moves a local song to the Recycle Bin and lists it as deleted", async () => {
        onInvoke("delete_track", null);
        const deleting = deleteTrack(local);
        await answer(true);
        await deleting;
        expect(invokeCalls("delete_track")).toEqual([{ path: local.uri, musicFolder: "/m", permanent: false }]);
        expect(useLibraryStore.getState().byId.has("l")).toBe(false);
        expect(useDeletedSongsStore.getState().byId.has("l")).toBe(true);
        expect(toast()).toBe("Deleted “Local”");
    });

    it("offers to delete permanently when the Recycle Bin refuses", async () => {
        onInvoke("delete_track", (args: { permanent: boolean }) => (args.permanent ? null : Promise.reject({ kind: "trash", message: "No Recycle Bin here." })));
        const deleting = deleteTrack(local);
        await answer(true);
        const second = await answer(true);
        if (second.type !== "confirm") throw new Error();
        expect(second.message).toContain("No Recycle Bin here.");
        await deleting;
        expect(invokeCalls("delete_track").map(args => args!.permanent)).toEqual([false, true]);
    });

    it("keeps the song when permanent deletion is declined", async () => {
        onInvoke("delete_track", () => Promise.reject({ kind: "trash", message: "No bin" }));
        const deleting = deleteTrack(local);
        await answer(true);
        await answer(false);
        await deleting;
        expect(useLibraryStore.getState().byId.has("l")).toBe(true);
    });

    it("reports other failures", async () => {
        onInvoke("delete_track", () => Promise.reject({ kind: "other", message: "in use" }));
        const deleting = deleteTrack(local);
        await answer(true);
        await deleting;
        expect(toast()).toBe("Couldn't delete “Local”: in use");
        onInvoke("delete_track", () => Promise.reject("plain"));
        const again = deleteTrack(local);
        await answer(true);
        await again;
        expect(toast()).toBe("Couldn't delete “Local”: plain");
    });

    it("does nothing without a folder, when declined, or during a re-download", async () => {
        useLibraryStore.setState({ musicFolder: null });
        await deleteTrack(local);
        useLibraryStore.setState({ musicFolder: "/m" });
        const declined = deleteTrack(local);
        await answer(false);
        await declined;
        useRedownloadStore.setState({ jobs: { l: { trackId: "l", title: "x", phase: "preparing", progress: null } } });
        await deleteTrack(local);
        expect(toast()).toBe("Wait for the re-download to finish first");
        expect(invokeCalls("delete_track")).toEqual([]);
    });

    it("ignores a second delete of the same song", async () => {
        let release!: () => void;
        onInvoke("delete_track", () => new Promise<void>(r => (release = r)));
        const first = deleteTrack(local);
        await answer(true);
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));
        await deleteTrack(local);
        expect(useDialogStore.getState().dialog).toBeNull();
        release();
        await first;
    });

    it("deletes a server song on the server", async () => {
        sessionMock.state.client = { deleteTrack: vi.fn(async () => ({ ...remote, uri: "A/s.mp3", deletedAt: "d", inTrash: true })) };
        const deleting = deleteTrack(remote);
        const dialog = await answer(true);
        if (dialog.type !== "confirm") throw new Error();
        expect(dialog.message).toContain("30 days");
        await deleting;
        expect(useLibraryStore.getState().byId.has("s")).toBe(false);
        expect(useDeletedSongsStore.getState().byId.get("s")?.inTrash).toBe(true);

        sessionMock.state.client.deleteTrack.mockRejectedValueOnce(new Error("offline"));
        const failing = deleteTrack(remote);
        await answer(true);
        await failing;
        expect(toast()).toBe("Couldn't delete “Remote”: offline");

        const declined = deleteTrack(remote);
        await answer(false);
        await declined;
    });

    it("trashes songs deleted on another device without asking", async () => {
        onInvoke("delete_track", (args: { path: string }) => (args.path === m4a.uri ? Promise.reject({ kind: "trash", message: "no bin" }) : null));
        useRedownloadStore.setState({ jobs: { s: { trackId: "s", title: "x", phase: "preparing", progress: null } } });
        expect(await trashDeletedElsewhere([local, m4a, remote])).toEqual(["l", "m"]);
        expect(invokeCalls("delete_track").every(args => args!.permanent === false)).toBe(true);
        expect(useLibraryStore.getState().byId.has("m")).toBe(false);
        expect(useLibraryStore.getState().byId.has("s")).toBe(true);
        useLibraryStore.setState({ musicFolder: null });
        expect(await trashDeletedElsewhere([local])).toEqual([]);
        expect(await (async () => {
            useLibraryStore.setState({ musicFolder: "/m" });
            return trashDeletedElsewhere([]);
        })()).toEqual([]);
    });

    it("offers deleting, disabled when it can't work", async () => {
        expect(deleteMenuItem(local).disabled).toBe(false);
        expect(deleteMenuItem(remote).disabled).toBe(false);
        useLibraryStore.setState({ offline: true, musicFolder: null });
        expect(deleteMenuItem(remote).disabled).toBe(true);
        expect(deleteMenuItem(local).disabled).toBe(true);
        deleteMenuItem(local).onSelect();
    });
});
