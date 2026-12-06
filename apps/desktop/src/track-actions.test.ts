import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOfflineStore } from "./server/offline-playlists";
import { useCollectionsStore } from "./stores/collections-store";
import { useLibraryStore } from "./stores/library-store";
import { useDialogStore, useNavigationStore, useToastStore } from "./stores/ui-store";
import { resetStore, track } from "./test/fixtures";
import { onInvoke } from "./test/tauri";
import {
    addToPlaylist,
    getNowPlayingMenuItems,
    getTrackMenuItems,
    goToAlbum,
    goToArtist,
    goToItems,
    keepItems,
    likeItem,
} from "./track-actions";

const song = track({ id: "a", title: "Song", artist: "Daft Punk, Pharrell", album: " Discovery " });
const bare = track({ id: "b", title: "Bare" });
const remote = track({ id: "s", title: "Remote", uri: "musicserver:s.mp3" });

beforeEach(() => {
    resetStore(useNavigationStore);
    resetStore(useLibraryStore);
    useDialogStore.setState({ dialog: null });
    useCollectionsStore.setState({ likedTracks: [], likedIds: new Set(), playlists: [] });
    useOfflineStore.setState({ kept: new Set(), downloaded: new Set() });
    onInvoke("server_pin_sync", null);
});

const page = () => useNavigationStore.getState().page;

describe("navigation", () => {
    it("goes to the first artist and the album", () => {
        goToArtist(song);
        expect(page()).toEqual({ name: "artist", artistKey: "daft punk" });
        goToAlbum(song);
        expect(page()).toEqual({ name: "album", albumKey: "discovery" });
    });

    it("does nothing without an artist or album", () => {
        goToArtist(bare);
        goToAlbum(bare);
        expect(page()).toEqual({ name: "songs" });
        expect(goToItems(bare).every(item => item.disabled)).toBe(true);
        expect(goToItems(song).some(item => item.disabled)).toBe(false);
    });
});

describe("menu items", () => {
    it("opens Add to playlist", () => {
        addToPlaylist(song);
        expect(useDialogStore.getState().dialog).toEqual({ type: "addToPlaylist", trackIds: ["a"] });
    });

    it("saves to or removes from Liked Songs", () => {
        const save = likeItem(song);
        expect(save.label).toBe("Save to Liked Songs");
        useCollectionsStore.setState({ likedIds: new Set(["a"]) });
        expect(likeItem(song).label).toBe("Remove from Liked Songs");
    });

    it("keeps server songs on this device", () => {
        expect(keepItems(remote)).toEqual([]);
        useLibraryStore.setState({ source: "server" });
        expect(keepItems(song)).toEqual([]);
        const [keep] = keepItems(remote);
        expect(keep.label).toBe("Keep on this device");
        keep.onSelect();
        expect(useOfflineStore.getState().kept.has("s")).toBe(true);
        expect(useToastStore.getState().toasts[0].message).toBe("“Remote” will play without a connection");

        const [stop] = keepItems(remote);
        expect(stop.label).toBe("Stop keeping on this device");
        useCollectionsStore.setState({ likedTracks: [{ trackId: "s", likedAt: "x" }] });
        useOfflineStore.setState({ downloaded: new Set(["liked"]) });
        stop.onSelect();
        expect(useOfflineStore.getState().kept.has("s")).toBe(false);
        expect(useToastStore.getState().toasts[0].message).toContain("a downloaded playlist has it");

        useOfflineStore.setState({ kept: new Set(["s"]), downloaded: new Set() });
        useToastStore.setState({ toasts: [] });
        keepItems(remote)[0].onSelect();
        expect(useToastStore.getState().toasts).toEqual([]);
    });

    it("lists every entry for a song", () => {
        const actions = { addToQueue: vi.fn(), playNext: vi.fn() };
        const items = getTrackMenuItems(song, actions);
        expect(items.map(item => item.label)).toEqual([
            "Play next",
            "Add to queue",
            "Add to playlist",
            "Save to Liked Songs",
            "Go to artist",
            "Go to album",
            "Change cover from file…",
            "Change cover from link…",
        ]);
        items[0].onSelect();
        items[1].onSelect();
        items[2].onSelect();
        expect(actions.playNext).toHaveBeenCalledWith(song);
        expect(actions.addToQueue).toHaveBeenCalledWith(song);
        expect(getNowPlayingMenuItems(song).map(item => item.label)).toEqual([
            "Add to playlist",
            "Go to artist",
            "Go to album",
            "Change cover from file…",
            "Change cover from link…",
        ]);
        onInvoke("write_user_library", null);
        onInvoke("read_user_library", null);
        items[3].onSelect();
        expect(useCollectionsStore.getState().likedIds.has("a")).toBe(true);
        items[4].onSelect();
        expect(page().name).toBe("artist");
    });
});
