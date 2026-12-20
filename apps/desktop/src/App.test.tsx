import { act, fireEvent, screen } from "@testing-library/react";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "./stores/ui-store";
import { useNavigationStore } from "./stores/ui-store";
import { resetStore } from "./test/fixtures";
import App from "./App";

// Pages, bars and the app-wide hooks have their own tests: here they're
// stand-ins, so this checks how App wires them up.
const stub = vi.hoisted(() => (name: string) => () => name);
vi.mock("./pages/songs/SongsPage", () => ({ SongsPage: stub("SongsPage") }));
vi.mock("./pages/playlists/PlaylistsPage", () => ({ PlaylistsPage: stub("PlaylistsPage") }));
vi.mock("./pages/playlist/CollectionPage", () => ({
    PlaylistPage: ({ playlistId }: { playlistId: string }) => <div>PlaylistPage {playlistId}</div>,
    LikedSongsPage: stub("LikedSongsPage"),
    HistoryPage: stub("HistoryPage"),
}));
vi.mock("./pages/browse/BrowsePages", () => ({
    AlbumsPage: stub("AlbumsPage"),
    AlbumPage: ({ albumKey }: { albumKey: string }) => <div>AlbumPage {albumKey}</div>,
    ArtistsPage: stub("ArtistsPage"),
    ArtistPage: ({ artistKey }: { artistKey: string }) => <div>ArtistPage {artistKey}</div>,
}));
vi.mock("./pages/player/PlayerPage", () => ({ PlayerPage: stub("PlayerPage") }));
vi.mock("./pages/visualizer/VisualizerPage", () => ({ VisualizerPage: stub("VisualizerPage") }));
vi.mock("./pages/downloads/DownloadsPage", () => ({ DownloadsPage: stub("DownloadsPage") }));
vi.mock("./pages/settings/SettingsPage", () => ({ SettingsPage: stub("SettingsPage") }));
vi.mock("./components/sidebar/Sidebar", () => ({ Sidebar: stub("Sidebar") }));
vi.mock("./components/bottom-bar/BottomBar", () => ({ BottomBar: stub("BottomBar") }));
vi.mock("./components/page-tabs/PageTabs", () => ({ PageTabs: ({ children }: { children: unknown }) => children }));

const m = vi.hoisted(() => {
    const cleanup = (name: string) => {
        const stop = vi.fn();
        return { start: vi.fn((..._args: unknown[]) => stop), stop, name };
    };
    return {
        restored: { value: false },
        idle: { value: false },
        server: { value: false },
        downloads: cleanup("downloads"),
        deleted: cleanup("deleted"),
        pause: cleanup("pause"),
        peer: cleanup("peer"),
        spotify: cleanup("spotify"),
        editing: cleanup("editing"),
        remote: cleanup("remote"),
        syncPeersNow: vi.fn(),
        startServerEvents: vi.fn(),
        stopServerEvents: vi.fn(),
        refreshCollectionsQuietly: vi.fn(async () => {}),
        refreshDeletedSongs: vi.fn(async () => {}),
        hooks: {
            useHistoryShortcuts: vi.fn(),
            useKeyboardShortcuts: vi.fn(),
            useMediaSession: vi.fn(),
            useServerPrefetch: vi.fn(),
            useServerPlaybackSync: vi.fn(),
            usePersistPlayback: vi.fn(),
        },
    };
});
vi.mock("./use-restore-playback", () => ({ useRestorePlayback: () => m.restored.value }));
vi.mock("./use-idle-mode", () => ({ useIdleMode: () => m.idle.value }));
vi.mock("./use-history-shortcuts", () => ({ useHistoryShortcuts: m.hooks.useHistoryShortcuts }));
vi.mock("./use-keyboard-shortcuts", () => ({ useKeyboardShortcuts: m.hooks.useKeyboardShortcuts }));
vi.mock("./use-media-session", () => ({ useMediaSession: m.hooks.useMediaSession }));
vi.mock("./use-server-prefetch", () => ({ useServerPrefetch: m.hooks.useServerPrefetch }));
vi.mock("./use-persist-playback", () => ({ usePersistPlayback: m.hooks.usePersistPlayback }));
vi.mock("./online/download-store", () => ({ listenForDownloads: m.downloads.start }));
vi.mock("./deleted-song-actions", () => ({ setUpDeletedSongs: m.deleted.start }));
vi.mock("./online/download-pause", () => ({ applySavedDownloadPause: m.pause.start }));
vi.mock("./peer/peer-session", () => ({ resumePeerSync: m.peer.start, syncPeersNow: m.syncPeersNow }));
vi.mock("./spotify/import-store", () => ({ resumeSpotifyImport: m.spotify.start }));
vi.mock("./track-edit-actions", () => ({ setUpTrackEditing: m.editing.start }));
vi.mock("./server/playback-sync", () => ({ handleRemoteCommands: m.remote.start, useServerPlaybackSync: m.hooks.useServerPlaybackSync }));
vi.mock("./server/server-events", () => ({ startServerEvents: m.startServerEvents, stopServerEvents: m.stopServerEvents }));
vi.mock("./stores/collections-store", () => ({ refreshCollectionsQuietly: m.refreshCollectionsQuietly }));
vi.mock("./stores/deleted-songs-store", () => ({ refreshDeletedSongs: m.refreshDeletedSongs }));
vi.mock("./settings", async importOriginal => ({ ...(await importOriginal<typeof import("./settings")>()), hasServer: () => m.server.value }));

const setUps = () => [m.downloads, m.deleted, m.pause, m.peer, m.spotify, m.editing, m.remote];

beforeEach(() => {
    vi.clearAllMocks();
    m.restored.value = true;
    m.idle.value = false;
    m.server.value = false;
    resetStore(useNavigationStore);
});

describe("App", () => {
    it("waits for the saved playback before showing anything", () => {
        m.restored.value = false;
        const { container, rerender } = render(<App />);
        expect(container).toBeEmptyDOMElement();
        // Saving starts only once the restore is done.
        expect(m.hooks.usePersistPlayback).toHaveBeenLastCalledWith(expect.anything(), false);
        expect(m.startServerEvents).not.toHaveBeenCalled();

        m.restored.value = true;
        rerender(<App />);
        expect(screen.getByText("Sidebar")).toBeInTheDocument();
        expect(screen.getByText("BottomBar")).toBeInTheDocument();
        expect(m.hooks.usePersistPlayback).toHaveBeenLastCalledWith(expect.anything(), true);
        expect(m.startServerEvents).toHaveBeenCalledTimes(1);
    });

    it("sets up app-wide work once, and stops it when closed", () => {
        const { unmount } = render(<App />);
        for (const s of setUps()) expect(s.start, s.name).toHaveBeenCalledTimes(1);
        const controller = m.editing.start.mock.calls[0][0];
        for (const hook of [m.hooks.useKeyboardShortcuts, m.hooks.useMediaSession, m.hooks.useServerPrefetch, m.hooks.useServerPlaybackSync]) {
            expect(hook).toHaveBeenCalledWith(controller, ...(hook.mock.calls[0].length > 1 ? [expect.anything()] : []));
        }
        expect(m.hooks.useHistoryShortcuts).toHaveBeenCalled();
        expect(m.remote.start).toHaveBeenCalledWith(controller, expect.any(Function));

        unmount();
        for (const s of setUps()) expect(s.stop, s.name).toHaveBeenCalledTimes(1);
        expect(m.stopServerEvents).toHaveBeenCalled();
    });

    it.each<[Page, string]>([
        [{ name: "songs" }, "SongsPage"],
        [{ name: "playlists" }, "PlaylistsPage"],
        [{ name: "playlist", playlistId: "p1" }, "PlaylistPage p1"],
        [{ name: "albums" }, "AlbumsPage"],
        [{ name: "album", albumKey: "k" }, "AlbumPage k"],
        [{ name: "artists" }, "ArtistsPage"],
        [{ name: "artist", artistKey: "band" }, "ArtistPage band"],
        [{ name: "liked" }, "LikedSongsPage"],
        [{ name: "history" }, "HistoryPage"],
        [{ name: "player" }, "PlayerPage"],
        [{ name: "visualizer" }, "VisualizerPage"],
        [{ name: "downloads" }, "DownloadsPage"],
        [{ name: "settings" }, "SettingsPage"],
    ])("shows the page for %o", (page, text) => {
        render(<App />);
        act(() => useNavigationStore.getState().navigate(page));
        expect(screen.getByText(text)).toBeInTheDocument();
    });

    it("tucks the bars away while idle", () => {
        m.idle.value = true;
        const { container } = render(<App />);
        expect(container.querySelector(".app-shell")).toHaveClass("app-shell--idle");
        for (const bar of container.querySelectorAll(".app-shell__bar")) expect(bar).toHaveAttribute("inert");
    });

    it("catches up with other devices when the window gets focus", () => {
        const { unmount } = render(<App />);
        fireEvent.focus(window);
        expect(m.syncPeersNow).toHaveBeenCalledTimes(1);
        expect(m.refreshCollectionsQuietly).not.toHaveBeenCalled();

        m.server.value = true;
        fireEvent.focus(window);
        expect(m.refreshCollectionsQuietly).toHaveBeenCalledTimes(1);
        expect(m.refreshDeletedSongs).toHaveBeenCalledTimes(1);

        unmount();
        fireEvent.focus(window);
        expect(m.syncPeersNow).toHaveBeenCalledTimes(2);
    });
});
