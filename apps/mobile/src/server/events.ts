import type { RemoteCommand } from "@music/api-client";
import { ServerEvents, type ServerEvent } from "@music/sync";
import * as Ssh from "../../modules/music-ssh";
import type { DownloadUpdate, OnlineTrack } from "@music/shared-types";
import { loadCollections } from "../library/collections-store";
import { loadDeletedSongs, useDeletedSongs } from "../library/deleted-songs";
import { refreshLibrary } from "../library/library-store";
import { syncDownloads } from "../offline/downloads";
import { applyImportEvent, loadImports, useImports } from "../spotify/import-store";
import { applyServerDownloadPause, loadServerDownloadPause } from "../online/download-pause";
import { applyDownloadUpdate, applyRedownloadDone, applyRedownloadUpdate, syncServerDownloads } from "../online/download-store";
import { forgetCover } from "../playback/covers";
import { player } from "../playback/controller";
import { notify } from "../ui/toast-store";
import { applyPlaybackEvent, applyPresenceEvent, loadDevices, runRemoteCommand } from "./devices";
import { refreshHistory } from "./history";
import { applyLibraryStatus, loadLibraryStatus } from "./library-status";
import { settings } from "../settings";
import { forgetServerData } from "./leave";
import { connectionLost, hasServer, serverClient, useSession } from "./session";

/** Library events come in bursts (a scan, an album upload). */
const LIBRARY_RELOAD_DELAY_MS = 500;
let libraryTimer: ReturnType<typeof setTimeout> | null = null;

function reloadLibrarySoon(): void {
    if (libraryTimer) clearTimeout(libraryTimer);
    libraryTimer = setTimeout(() => {
        libraryTimer = null;
        void refreshLibrary().then(() => syncDownloads());
    }, LIBRARY_RELOAD_DELAY_MS);
}

/** Everything that may have changed while not listening. */
function catchUp(): void {
    reloadLibrarySoon();
    void loadLibraryStatus();
    void loadCollections().then(() => syncDownloads());
    void loadDevices();
    void syncServerDownloads();
    void loadServerDownloadPause();
    refreshHistory();
    if (useDeletedSongs.getState().loaded) void loadDeletedSongs();
    if (useImports.getState().loaded) void loadImports();
}

async function handle(event: ServerEvent): Promise<void> {
    switch (event.type) {
        case "ready":
        case "resync":
            catchUp();
            return;
        case "library":
            applyLibraryStatus(event.payload);
            reloadLibrarySoon();
            return;
        case "collections": {
            const by = (event.payload as { by?: string | null } | undefined)?.by;
            if (by && by === events.deviceId) return;
            await loadCollections();
            void syncDownloads();
            return;
        }
        case "spotifyImport":
            applyImportEvent(event.payload as Parameters<typeof applyImportEvent>[0]);
            return;
        case "deletedSongs":
            void loadDeletedSongs();
            return;
        case "cover":
            forgetCover((event.payload as { trackId: string }).trackId);
            return;
        case "downloadsPaused":
            applyServerDownloadPause((event.payload as { paused: boolean }).paused);
            return;
        case "download":
            applyDownloadUpdate(event.payload as DownloadUpdate & { onlineTrack?: OnlineTrack });
            return;
        case "redownload":
            applyRedownloadUpdate(event.payload as Parameters<typeof applyRedownloadUpdate>[0]);
            return;
        case "redownloadDone":
            applyRedownloadDone((event.payload as { oldId: string }).oldId);
            reloadLibrarySoon();
            return;
        case "playback":
            applyPlaybackEvent(event.payload as Parameters<typeof applyPlaybackEvent>[0]);
            return;
        case "presence":
            applyPresenceEvent(event.payload as Parameters<typeof applyPresenceEvent>[0]);
            return;
        case "command": {
            const { target, command } = event.payload as {
                target: string;
                command: RemoteCommand;
            };
            if (target === events.deviceId) runRemoteCommand(player, command);
            return;
        }
        case "history":
            refreshHistory();
            return;
        case "serverRemoved": {
            // As on the desktop: the phone goes back to its own music folder.
            const server = settings().server;
            events.stop();
            if (server) void forgetServerData(server.serverId);
            notify("The server was removed from the desktop app. This phone now plays its own music folder.");
            return;
        }
        case "unauthorized":
            // The server forgot this phone: reconnecting pairs it again.
            events.stop();
            connectionLost("The server asked this phone to pair again.");
            return;
    }
}

export const events = new ServerEvents({
    wanted: () => hasServer() && useSession.getState().url !== null,
    client: serverClient,
    onEvent: handle,
    transportUp: async () => Ssh.isConnected(),
    onTransportLost: () => connectionLost(),
});
