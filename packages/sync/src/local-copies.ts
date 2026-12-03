import type { ApiClient } from "@music/api-client";
import type { LikedTrack, Playlist, UserLibraryStore } from "@music/shared-types";
import type { UserLibraryFile } from "./local-store";
import { syncPlatform } from "./platform";

/**
 * Moving a device's own playlists and likes to and from a server, the same
 * way on the desktop and the phone. Song ids come from the audio, so the
 * same song has the same id on both sides and nothing is remapped.
 */

const PLAYLISTS_PER_REQUEST = 20;
const LIKES_PER_REQUEST = 5000;

function copiedKey(serverId: string): string {
    return `music-collections-copied-${serverId}`;
}

/**
 * Copies this device's own playlists and likes to the server, once per
 * server: playlists keep their ids (the server skips ones it has), likes
 * their dates. Returns true when anything was sent.
 */
export async function copyCollectionsOnce(
    serverId: string,
    local: UserLibraryStore,
    client: ApiClient
): Promise<boolean> {
    const { storage } = syncPlatform();
    if (storage.getItem(copiedKey(serverId))) return false;

    const [playlists, likes] = await Promise.all([local.listPlaylists(), local.listLikedTracks()]);

    for (let i = 0; i < playlists.length; i += PLAYLISTS_PER_REQUEST) {
        await client.importPlaylists(playlists.slice(i, i + PLAYLISTS_PER_REQUEST));
    }

    for (let i = 0; i < likes.length; i += LIKES_PER_REQUEST) {
        await client.importLikes(likes.slice(i, i + LIKES_PER_REQUEST));
    }

    storage.setItem(copiedKey(serverId), new Date().toISOString());
    return playlists.length + likes.length > 0;
}

/** Forgets that this device's collections went to the server (it left). */
export function forgetCollectionsCopied(serverId: string): void {
    syncPlatform().storage.removeItem(copiedKey(serverId));
}

/** The local document's shape (version 1, see local-store.ts). */
interface LocalDocument {
    version: number;
    userId: string;
    playlists: Playlist[];
    likedTracks: LikedTrack[];
}

/**
 * Merges the server's playlists and likes into this device's own, before
 * it leaves the server: the server's version of a playlist wins, ones only
 * on this device are kept, and likes are combined. Writes the document
 * directly, so make a new store afterwards.
 */
export async function copyCollectionsBack(
    client: ApiClient,
    file: UserLibraryFile,
    userId: string
): Promise<void> {
    const collections = await client.collections();

    const raw = await file.read(userId);
    const local: LocalDocument = raw
        ? (JSON.parse(raw) as LocalDocument)
        : { version: 1, userId, playlists: [], likedTracks: [] };

    const fromServer = collections.playlists.map(playlist => ({ ...playlist, ownerId: userId }));
    const serverIds = new Set(fromServer.map(p => p.id));
    const liked = new Set(local.likedTracks.map(l => l.trackId));

    const merged: LocalDocument = {
        ...local,
        playlists: [...local.playlists.filter(p => !serverIds.has(p.id)), ...fromServer],
        likedTracks: [...local.likedTracks, ...collections.likes.filter(l => !liked.has(l.trackId))],
    };

    await file.write(userId, JSON.stringify(merged, null, 2));
}
