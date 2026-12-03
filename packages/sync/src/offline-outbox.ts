import { ApiError, type ApiClient, type Collections } from "@music/api-client";
import type { LikedTrack, Playlist } from "@music/shared-types";
import { syncPlatform } from "./platform";
import { moveEntry } from "./reorder";

/**
 * Changes to the server's playlists and likes made while it can't be
 * reached. Each is applied to the offline copy at once (so the app shows
 * it) and queued; on reconnect the queue is sent in order.
 *
 * Playlists made offline get their id here and keep it on the server.
 * Songs added offline get temporary entry ids; when the queue is sent,
 * they're mapped to the ids the server gives them, so later moves and
 * removals of those entries still find them.
 */
export type OutboxOp =
    | { kind: "createPlaylist"; id: string; name: string; description?: string }
    | { kind: "renamePlaylist"; playlistId: string; name: string }
    | { kind: "deletePlaylist"; playlistId: string }
    | { kind: "addTracks"; playlistId: string; trackIds: string[]; entryIds: string[] }
    | { kind: "removeEntry"; playlistId: string; entryId: string }
    | { kind: "moveEntry"; playlistId: string; entryId: string; toIndex: number }
    | { kind: "setLiked"; trackId: string; liked: boolean }
    | { kind: "likeTracks"; likes: LikedTrack[] }
    | { kind: "setLikedAt"; trackId: string; likedAt: string }
    | { kind: "replaceTrackIds"; changes: [string, string][] };

function now(): string {
    return new Date().toISOString();
}

function newId(): string {
    return syncPlatform().uuid();
}

function playlistIn(collections: Collections, id: string): Playlist {
    const playlist = collections.playlists.find(p => p.id === id);
    if (!playlist) throw new ApiError("notFound", "No such playlist.");
    return playlist;
}

function replacePlaylist(collections: Collections, playlist: Playlist): Collections {
    return { ...collections, playlists: collections.playlists.map(p => (p.id === playlist.id ? playlist : p)) };
}

/**
 * Applies `op` to the offline copy, as the server would. Returns the new
 * copy and the op to queue (with any ids it made filled in).
 */
export function applyOp(collections: Collections, op: OutboxOp): Collections {
    switch (op.kind) {
        case "createPlaylist": {
            const timestamp = now();
            const playlist: Playlist = {
                id: op.id,
                ownerId: "server",
                name: op.name,
                ...(op.description ? { description: op.description } : {}),
                createdAt: timestamp,
                updatedAt: timestamp,
                entries: [],
            };
            return { ...collections, playlists: [...collections.playlists, playlist] };
        }

        case "renamePlaylist":
            return replacePlaylist(collections, { ...playlistIn(collections, op.playlistId), name: op.name, updatedAt: now() });

        case "deletePlaylist":
            return { ...collections, playlists: collections.playlists.filter(p => p.id !== op.playlistId) };

        case "addTracks": {
            const playlist = playlistIn(collections, op.playlistId);
            const timestamp = now();
            const added = op.trackIds.map((trackId, index) => ({ entryId: op.entryIds[index], trackId, addedAt: timestamp }));
            return replacePlaylist(collections, { ...playlist, entries: [...playlist.entries, ...added], updatedAt: timestamp });
        }

        case "removeEntry": {
            const playlist = playlistIn(collections, op.playlistId);
            return replacePlaylist(collections, {
                ...playlist,
                entries: playlist.entries.filter(e => e.entryId !== op.entryId),
                updatedAt: now(),
            });
        }

        case "moveEntry": {
            const playlist = playlistIn(collections, op.playlistId);
            return replacePlaylist(collections, { ...playlist, entries: moveEntry(playlist.entries, op.entryId, op.toIndex), updatedAt: now() });
        }

        case "setLiked": {
            const liked = collections.likes.some(l => l.trackId === op.trackId);
            if (op.liked && !liked) return { ...collections, likes: [...collections.likes, { trackId: op.trackId, likedAt: now() }] };
            if (!op.liked && liked) return { ...collections, likes: collections.likes.filter(l => l.trackId !== op.trackId) };
            return collections;
        }

        case "setLikedAt":
            return {
                ...collections,
                likes: collections.likes.map(l => (l.trackId === op.trackId ? { ...l, likedAt: op.likedAt } : l)),
            };

        case "likeTracks": {
            const liked = new Set(collections.likes.map(l => l.trackId));
            const added = op.likes.filter(like => !liked.has(like.trackId) && liked.add(like.trackId));
            return { ...collections, likes: [...collections.likes, ...added] };
        }

        case "replaceTrackIds": {
            const changes = new Map(op.changes);
            const id = (trackId: string) => changes.get(trackId) ?? trackId;
            const seen = new Set<string>();

            return {
                playlists: collections.playlists.map(p => ({
                    ...p,
                    entries: p.entries.map(e => ({ ...e, trackId: id(e.trackId) })),
                })),
                likes: collections.likes
                    .map(l => ({ ...l, trackId: id(l.trackId) }))
                    .filter(l => !seen.has(l.trackId) && seen.add(l.trackId)),
            };
        }
    }
}

/** Fills in the ids an op makes, so the copy and the server agree. */
export function prepareOp(op: OutboxOp): OutboxOp {
    if (op.kind === "addTracks" && op.entryIds.length !== op.trackIds.length) {
        return { ...op, entryIds: op.trackIds.map(() => newId()) };
    }
    return op;
}

/** The result of sending the queue. */
export interface FlushResult {
    /** Sent (or dropped as no longer applicable). */
    done: number;
    /** Still queued: the connection dropped while sending. */
    remaining: OutboxOp[];
}

/**
 * Sends `ops` in order. An op the server no longer can apply (its playlist
 * was deleted elsewhere, say) is dropped; a dropped connection stops the
 * flush and keeps the rest.
 */
export async function flushOps(client: ApiClient, ops: OutboxOp[]): Promise<FlushResult> {
    // Temporary entry id (made offline) → the server's.
    const entryIds = new Map<string, string>();
    const entry = (id: string) => entryIds.get(id) ?? id;

    for (let index = 0; index < ops.length; index++) {
        const op = ops[index];

        try {
            switch (op.kind) {
                case "createPlaylist":
                    await client.createPlaylist(op.name, op.description, op.id);
                    break;
                case "renamePlaylist":
                    await client.renamePlaylist(op.playlistId, op.name);
                    break;
                case "deletePlaylist":
                    await client.deletePlaylist(op.playlistId);
                    break;
                case "addTracks": {
                    const playlist = await client.addTracks(op.playlistId, op.trackIds);
                    // The server appends them in order, at the end.
                    const added = playlist.entries.slice(playlist.entries.length - op.trackIds.length);
                    added.forEach((serverEntry, i) => entryIds.set(op.entryIds[i], serverEntry.entryId));
                    break;
                }
                case "removeEntry":
                    await client.removeEntry(op.playlistId, entry(op.entryId));
                    break;
                case "moveEntry":
                    await client.moveEntry(op.playlistId, entry(op.entryId), op.toIndex);
                    break;
                case "setLiked":
                    await client.setLiked(op.trackId, op.liked);
                    break;
                case "likeTracks":
                    await client.importLikes(op.likes);
                    break;
                case "setLikedAt":
                    await client.setLikedAt(op.trackId, op.likedAt);
                    break;
                case "replaceTrackIds":
                    await client.replaceTrackIds(new Map(op.changes));
                    break;
            }
        } catch (error) {
            if (error instanceof ApiError && error.kind === "network") {
                return { done: index, remaining: ops.slice(index) };
            }
            // Not applicable any more (or refused): drop it and go on.
            console.warn(`Dropped an offline change (${op.kind}): ${error}`);
        }
    }

    return { done: ops.length, remaining: [] };
}

// ---------- Storage, per server ----------

function key(serverId: string): string {
    return `music-server-outbox-${serverId}`;
}

export function loadOutbox(serverId: string): OutboxOp[] {
    try {
        const raw = syncPlatform().storage.getItem(key(serverId));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? (parsed as OutboxOp[]) : [];
    } catch {
        return [];
    }
}

export function saveOutbox(serverId: string, ops: OutboxOp[]): void {
    try {
        if (ops.length === 0) syncPlatform().storage.removeItem(key(serverId));
        else syncPlatform().storage.setItem(key(serverId), JSON.stringify(ops));
    } catch {
        // Storage full: the change stays on this device only.
    }
}

export function clearOutbox(serverId: string): void {
    saveOutbox(serverId, []);
}
