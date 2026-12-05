import "./platform/storage";
import { reportPlayback } from "@music/sync";
import { loadCollections } from "./library/collections-store";
import { loadSavedLibrary, refreshLibrary, rescanFolder, useLibrary } from "./library/library-store";
import { applySavedDownloadPause } from "./online/download-pause";
import { startOnline } from "./online/local-online";
import { player } from "./playback/controller";
import { events } from "./server/events";
import { hasServer, onConnected, serverClient, startSession, useSession } from "./server/session";
import { runSync } from "./server/sync";
import { resumeImports } from "./spotify/import-store";
import { onPeerLibraryChanged, resumePeerSync } from "./peer/peer-session";

/**
 * Starts everything that runs for the app's whole life: the phone's own
 * library, and with a server the connection, live events, syncing on every
 * reconnect, and sharing playback.
 */
export function startApp(): () => void {
    loadSavedLibrary();
    void loadCollections();
    restoreWhenLibraryLoads();
    startOnline();
    void applySavedDownloadPause();
    resumeImports();

    // Syncing with the person's other devices, if it's on: their changes
    // (and peer mode starting or stopping) reload playlists and likes.
    const stopPeer = onPeerLibraryChanged(() => void loadCollections());
    resumePeerSync();

    // Without a server the folder is the library; with one, its songs the
    // server lacks show before the connection is up.
    if (hasServer()) void rescanFolder();
    else void refreshLibrary();

    const stopConnected = onConnected(() => {
        events.restart();
        void runSync();
    });

    // The tunnel went away: stop the socket until it's back.
    const stopStatus = useSession.subscribe((state, previous) => {
        if (state.url === null && previous.url !== null) events.stop();
    });

    const stopReporting = reportPlayback(player, {
        enabled: hasServer,
        client: serverClient,
    });
    const stopSession = startSession();

    return () => {
        stopPeer();
        stopConnected();
        stopStatus();
        stopReporting();
        stopSession();
        events.stop();
        player.save();
    };
}

function restoreWhenLibraryLoads(): void {
    const { byId } = useLibrary.getState();
    if (byId.size > 0) {
        player.restore(byId);
        return;
    }
    const stop = useLibrary.subscribe(state => {
        if (state.byId.size === 0) return;
        stop();
        player.restore(state.byId);
    });
}
