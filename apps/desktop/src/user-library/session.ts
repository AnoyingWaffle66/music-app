import { invoke } from "@tauri-apps/api/core";
import type { UserLibraryStore } from "@music/shared-types";
import { serverClient } from "../server/server-session";
import { loadSettings } from "../settings";
import {
    LocalJsonUserLibraryStore,
    PeerUserLibraryStore,
    ServerUserLibraryStore,
    type UserLibraryFile,
} from "@music/sync";
import { desktopPeerLibrary } from "../peer/peer-library";

/**
 * There are no accounts: on its own, a device's playlists belong to a
 * single local user; paired with a server in server mode, they're the
 * server's, shared by every device paired with it.
 */
export const LOCAL_USER_ID = "local";

/** `<app data>/users/<user>/library.json`, through music-core. */
export const userLibraryFile: UserLibraryFile = {
    read: userId => invoke<string | null>("read_user_library", { userId }),
    write: (userId, contents) => invoke("write_user_library", { userId, contents }),
};

/** The store for where the library comes from now (see Settings > Server and Sync devices). */
export function createUserLibraryStore(): UserLibraryStore {
    const settings = loadSettings();

    if (settings.server) {
        return new ServerUserLibraryStore(settings.server.serverId, serverClient);
    }

    if (settings.peer) {
        return new PeerUserLibraryStore(desktopPeerLibrary);
    }

    return createLocalUserLibraryStore();
}

/** This device's own playlists and likes, whatever the mode. */
export function createLocalUserLibraryStore(): UserLibraryStore {
    return new LocalJsonUserLibraryStore(LOCAL_USER_ID, userLibraryFile);
}
