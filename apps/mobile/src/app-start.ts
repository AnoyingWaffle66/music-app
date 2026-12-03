import "./platform/storage";
import { reportPlayback } from "@music/sync";
import { syncCollections, loadCollections, forgetCollections } from "./library/collections-store";
import { forgetDeletedSongs } from "./library/deleted-songs";
import { forgetImports } from "./spotify/import-store";
import { forgetLibrary, loadSavedLibrary, refreshLibrary, useLibrary } from "./library/library-store";
import { syncDownloads } from "./offline/downloads";
import { player } from "./playback/controller";
import { removeAllSongs } from "./playback/song-cache";
import { useDevices } from "./server/devices";
import { events } from "./server/events";
import { useHistory } from "./server/history";
import { hasServer, onConnected, serverClient, signOut, startSession, useSession } from "./server/session";

/**
 * Starts everything that runs for the app's whole life: the connection,
 * live events, syncing on every reconnect, and sharing playback.
 */
export function startApp(): () => void {
    loadSavedLibrary();
    void loadCollections();
    restoreWhenLibraryLoads();

    const stopConnected = onConnected(() => {
        events.restart();
        void (async () => {
            await refreshLibrary();
            await syncCollections();
            await syncDownloads();
        })();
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

/** Signs out and removes this server's data from the phone. */
export async function leaveServer(): Promise<void> {
    events.stop();
    player.reset();
    await signOut();
    forgetLibrary();
    forgetCollections();
    forgetDeletedSongs();
    forgetImports();
    removeAllSongs();
    useDevices.setState({ devices: [], error: null });
    useHistory.setState({ plays: [], status: "idle", error: null });
}
