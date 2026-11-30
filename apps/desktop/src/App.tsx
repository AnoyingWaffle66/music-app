import { useEffect, useMemo, useState } from "react";

import { BottomBar } from "./components/bottom-bar/BottomBar";
import { DialogHost } from "./components/dialogs/DialogHost";
import { Sidebar } from "./components/sidebar/Sidebar";
import { PlayerPage } from "./pages/player/PlayerPage";
import { LikedSongsPage, PlaylistPage } from "./pages/playlist/CollectionPage";
import { PlaylistsPage } from "./pages/playlists/PlaylistsPage";
import { SongsPage } from "./pages/songs/SongsPage";
import { listenForDownloads } from "./online/download-store";
import { PlaybackControllerDesktop } from "./playback-controller";
import { PlaybackProvider } from "./playback-context";
import { useNavigationStore } from "./stores/ui-store";
import { usePersistPlayback } from "./use-persist-playback";
import { usePlayerActions } from "./use-player-actions";
import { useRestorePlayback } from "./use-restore-playback";

import "./App.css";

function MainView() {
    const page = useNavigationStore(state => state.page);

    switch (page.name) {
        case "songs":
            return <SongsPage />;
        case "playlists":
            return <PlaylistsPage />;
        case "playlist":
            // Keyed so per-playlist state (open menus, scroll) resets.
            return <PlaylistPage key={page.playlistId} playlistId={page.playlistId} />;
        case "liked":
            return <LikedSongsPage />;
        case "player":
            return <PlayerPage />;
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

    return (
        <>
            <PlaybackPersistence controller={controller} enabled={initialized} />

            {initialized && (
                <PlaybackProvider value={playback}>
                    <div className="app-shell">
                        <Sidebar />

                        <main className="app-main">
                            <MainView />
                        </main>

                        <BottomBar />
                    </div>

                    <DialogHost />
                </PlaybackProvider>
            )}
        </>
    );
}

export default App;
