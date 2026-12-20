import { useEffect, useMemo, useState } from "react";

import { BottomBar } from "./components/bottom-bar/BottomBar";
import { DialogHost } from "./components/dialogs/DialogHost";
import { ErrorBoundary } from "./components/error-boundary/ErrorBoundary";
import { Sidebar } from "./components/sidebar/Sidebar";
import { PageTabs } from "./components/page-tabs/PageTabs";
import { DownloadsPage } from "./pages/downloads/DownloadsPage";
import { AlbumPage, AlbumsPage, ArtistPage, ArtistsPage } from "./pages/browse/BrowsePages";
import { PlayerPage } from "./pages/player/PlayerPage";
import { HistoryPage, LikedSongsPage, PlaylistPage } from "./pages/playlist/CollectionPage";
import { PlaylistsPage } from "./pages/playlists/PlaylistsPage";
import { SettingsPage } from "./pages/settings/SettingsPage";
import { SongsPage } from "./pages/songs/SongsPage";
import { VisualizerPage } from "./pages/visualizer/VisualizerPage";
import { LyricsPage } from "./pages/lyrics/LyricsPage";
import { applySavedDownloadPause } from "./online/download-pause";
import { listenForDownloads } from "./online/download-store";
import { resumeSpotifyImport } from "./spotify/import-store";
import { PlaybackControllerDesktop } from "./playback-controller";
import { PlaybackProvider } from "./playback-context";
import { useNavigationStore } from "./stores/ui-store";
import { useHistoryShortcuts } from "./use-history-shortcuts";
import { useIdleMode } from "./use-idle-mode";
import { useKeyboardShortcuts } from "./use-keyboard-shortcuts";
import { useMediaSession } from "./use-media-session";
import { usePersistPlayback } from "./use-persist-playback";
import { usePlayerActions } from "./use-player-actions";
import { useRestorePlayback } from "./use-restore-playback";
import { useServerPrefetch } from "./use-server-prefetch";
import { useLoudnessLibrary, useLoudnessPrefetch } from "./use-loudness-prefetch";
import { refreshCollectionsQuietly } from "./stores/collections-store";
import { refreshDeletedSongs } from "./stores/deleted-songs-store";
import { hasServer } from "./settings";
import { startServerEvents, stopServerEvents } from "./server/server-events";
import { handleRemoteCommands, useServerPlaybackSync } from "./server/playback-sync";
import { setUpTrackEditing } from "./track-edit-actions";
import { setUpDeletedSongs } from "./deleted-song-actions";
import { resumePeerSync, syncPeersNow } from "./peer/peer-session";

import "./App.css";

function MainView() {
    const page = useNavigationStore(state => state.page);

    // Keyed by page so going to another page clears an error.
    return (
        <PageTabs page={page}>
            <ErrorBoundary resetKey={page}>
                <PageView />
            </ErrorBoundary>
        </PageTabs>
    );
}

function PageView() {
    const page = useNavigationStore(state => state.page);

    switch (page.name) {
        case "songs":
            return <SongsPage />;
        case "playlists":
            return <PlaylistsPage />;
        case "playlist":
            // Keyed so per-playlist state (open menus, scroll) resets.
            return <PlaylistPage key={page.playlistId} playlistId={page.playlistId} />;
        case "albums":
            return <AlbumsPage />;
        case "album":
            return <AlbumPage key={page.albumKey} albumKey={page.albumKey} />;
        case "artists":
            return <ArtistsPage />;
        case "artist":
            return <ArtistPage key={page.artistKey} artistKey={page.artistKey} />;
        case "liked":
            return <LikedSongsPage />;
        case "history":
            return <HistoryPage />;
        case "player":
            return <PlayerPage />;
        case "visualizer":
            return <VisualizerPage />;
        case "lyrics":
            return <LyricsPage />;
        case "downloads":
            return <DownloadsPage />;
        case "settings":
            return <SettingsPage />;
    }
}

/**
 * Renders nothing; isolated in its own component so queue changes it listens
 * for don't re-render the whole app.
 */
function PlaybackPersistence({
    controller,
    enabled,
}: {
    controller: PlaybackControllerDesktop;
    enabled: boolean;
}) {
    usePersistPlayback(controller, enabled);
    return null;
}

function App() {
    const [controller] = useState(() => new PlaybackControllerDesktop());
    const initialized = useRestorePlayback(controller);
    const actions = usePlayerActions(controller);
    const playback = useMemo(() => ({ controller, actions }), [controller, actions]);

    // Downloads outlive the search page, so listen app-wide.
    useEffect(() => listenForDownloads(), []);
    useEffect(() => setUpDeletedSongs(), []);
    useEffect(() => applySavedDownloadPause(), []);
    // Syncing with the person's other devices, if it's on.
    useEffect(() => resumePeerSync(), []);
    // Picks up a Spotify import that was interrupted by closing the app.
    useEffect(() => resumeSpotifyImport(), []);
    // Cover changes and re-downloads swap files under the player.
    useEffect(() => setUpTrackEditing(controller), [controller]);
    useHistoryShortcuts();
    useKeyboardShortcuts(controller, actions);
    useMediaSession(controller, actions);
    useServerPrefetch(controller);
    useLoudnessPrefetch(controller);
    useLoudnessLibrary();
    // Server mode: share what plays here, and take commands from other devices.
    useServerPlaybackSync(controller);
    useEffect(() => handleRemoteCommands(controller, actions.player.togglePlayback), [controller, actions]);
    // Live updates from the server, once the library is loaded.
    useEffect(() => {
        if (!initialized) return;
        startServerEvents();
        return stopServerEvents;
    }, [initialized]);
    // Other devices change the server's playlists; catch up on return.
    useEffect(() => {
        const onFocus = () => {
            syncPeersNow();
            if (!hasServer()) return;
            void refreshCollectionsQuietly();
            void refreshDeletedSongs();
        };

        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, []);
    const idle = useIdleMode(controller);

    return (
        <>
            <PlaybackPersistence controller={controller} enabled={initialized} />

            {initialized && (
                <PlaybackProvider value={playback}>
                    <div className={idle ? "app-shell app-shell--idle" : "app-shell"}>
                        {/* Wrappers are display: contents; inert keeps the
                            off-screen bars out of the tab order. */}
                        <div className="app-shell__bar" inert={idle}>
                            <Sidebar />
                        </div>

                        <main className="app-main">
                            <MainView />
                        </main>

                        <div className="app-shell__bar" inert={idle}>
                            <BottomBar />
                        </div>
                    </div>

                    <DialogHost />
                </PlaybackProvider>
            )}
        </>
    );
}

export default App;
