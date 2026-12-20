import "./platform/storage";
import { reportPlayback } from "@music/sync";
import { loadCollections } from "./library/collections-store";
import { loadDeletedSongs, trashSongsDeletedElsewhere } from "./library/deleted-songs";
import {
    forgetPeerSongs,
    loadPeerSongs,
    loadSavedLibrary,
    refreshLibrary,
    rescanFolder,
    syncPeerSongs,
    useLibrary,
} from "./library/library-store";
import { syncDownloads } from "./offline/downloads";
import { applySavedDownloadPause } from "./online/download-pause";
import { startOnline } from "./online/local-online";
import { player } from "./playback/controller";
import { startEqualizer } from "./playback/equalizer";
import { events } from "./server/events";
import { hasServer, onConnected, serverClient, startSession, useSession } from "./server/session";
import { runSync } from "./server/sync";
import { resumeImports } from "./spotify/import-store";
import { isPeerMode, onPeerFiles, onPeerLibraryChanged, peerOnline, resumePeerSync, usePeerSession } from "./peer/peer-session";

/**
 * Starts everything that runs for the app's whole life: the phone's own
 * library, and with a server the connection, live events, syncing on every
 * reconnect, and sharing playback.
 */
export function startApp(): () => void {
    loadSavedLibrary();
    void loadCollections();
    const stopRestoring = restoreWhenLibraryLoads();
    startOnline();
    void applySavedDownloadPause();
    const stopEqualizer = startEqualizer();
    resumeImports();

    // Syncing with the person's other devices, if it's on: their changes
    // (and peer mode starting or stopping) reload playlists and likes, their
    // songs show in the library, and downloaded playlists fetch what's new.
    const stopPeer = onPeerLibraryChanged(() => {
        if (isPeerMode()) void syncPeerSongs().then(() => trashSongsDeletedElsewhere());
        else forgetPeerSongs();
        void loadDeletedSongs();
        void loadCollections().then(() => syncDownloads());
    });
    const stopPeerFiles = onPeerFiles(payload => {
        if ((payload as { kind?: string }).kind === "inventory") void loadPeerSongs().then(() => syncDownloads());
    });
    const stopPeerOnline = usePeerSession.subscribe((state, previous) => {
        if (peerOnline(state.status) && !peerOnline(previous.status)) void syncDownloads();
    });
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
        stopRestoring();
        stopEqualizer();
        stopPeer();
        stopPeerFiles();
        stopPeerOnline();
        stopConnected();
        stopStatus();
        stopReporting();
        stopSession();
        events.stop();
        player.save();
    };
}

/** Returns a function that stops waiting (nothing to do if it restored at once). */
function restoreWhenLibraryLoads(): () => void {
    const { byId } = useLibrary.getState();
    if (byId.size > 0) {
        player.restore(byId);
        return () => {};
    }
    const stop = useLibrary.subscribe(state => {
        if (state.byId.size === 0) return;
        stop();
        player.restore(state.byId);
    });
    return stop;
}
