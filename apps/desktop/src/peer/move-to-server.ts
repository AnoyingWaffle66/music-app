import { invoke } from "@tauri-apps/api/core";
import { describeServerError, serverClient, setUpServer } from "../server/server-session";
import { loadSettings } from "../settings";
import { savePeerHandledIds, switchDeletedSongsToCurrentMode } from "../stores/deleted-songs-store";
import { notify } from "../stores/ui-store";
import { keepPeerLibraryHere, refreshPeerStatus, watchMove, type PeerDocument } from "./peer-session";

/**
 * Moving a peer-synced library to a server, for good (a library is synced
 * one way or the other, never both). Run from a computer, which keeps
 * every song:
 *
 * 1. The shared playlists, likes and deleted list become this computer's
 *    own, so the server setup copies them over like any first sync.
 * 2. The server is set up (or joined) as from Settings › Server. Its first
 *    sync uploads every song it lacks; stopping and starting again picks
 *    up where it was, as the server skips songs it has.
 * 3. The deleted list goes to the server (no files: they're gone already).
 * 4. The move is recorded for the other devices, which then offer to
 *    join the server. This computer keeps answering them until each has
 *    heard (see `finishMoveWhenAllHeard`).
 */
export async function moveToServer(host: string, user: string, password: string, port: number): Promise<boolean> {
    const document = await invoke<PeerDocument>("peer_document");
    await keepPeerLibraryHere(document);

    if (!(await setUpServer(host, user, password, port, { fromPeerSync: true }))) return false;

    const server = loadSettings().server;
    if (!server) return false;

    savePeerHandledIds(new Set());
    await invoke("peer_set_pull_folder", { folder: null }).catch(() => {});

    // Told in the final toast: the toast store shows one at a time, so a
    // toast of its own here would be replaced before anyone could read it.
    let deletedListProblem = "";
    if (document.deletedSongs.length > 0) {
        try {
            await (await serverClient()).importDeletedSongs(document.deletedSongs);
        } catch (error) {
            deletedListProblem = ` The deleted songs list didn't reach the server: ${describeServerError(error)}`;
        }
    }
    await switchDeletedSongsToCurrentMode();

    try {
        await invoke("peer_record_moved", { serverId: server.serverId, host: server.host });
    } catch (error) {
        console.warn(`Couldn't tell the other devices about the move: ${error}`);
    }
    watchMove();
    await refreshPeerStatus();

    notify(`Moved to the server. Songs are uploading; your other devices are told when they next sync.${deletedListProblem}`);
    return true;
}
