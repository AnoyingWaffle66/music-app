import type { UserLibraryStore } from "@music/shared-types";
import { serverClient } from "../server/server-session";
import { loadSettings } from "../settings";
import { LocalJsonUserLibraryStore } from "./local-json-store";
import { ServerUserLibraryStore } from "./server-store";

/**
 * There are no accounts: on its own, a device's playlists belong to a
 * single local user; paired with a server in server mode, they're the
 * server's, shared by every device paired with it.
 */
export const LOCAL_USER_ID = "local";

/** The store for where the library comes from now (see Settings > Server). */
export function createUserLibraryStore(): UserLibraryStore {
    const settings = loadSettings();

    if (settings.libraryMode === "server" && settings.server) {
        return new ServerUserLibraryStore(settings.server.serverId, serverClient);
    }

    return new LocalJsonUserLibraryStore(LOCAL_USER_ID);
}

/** This device's own playlists and likes, whatever the mode. */
export function createLocalUserLibraryStore(): UserLibraryStore {
    return new LocalJsonUserLibraryStore(LOCAL_USER_ID);
}
