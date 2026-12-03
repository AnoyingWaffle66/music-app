import { ApiError, type ApiClient, type Collections } from "@music/api-client";
import type { LikedTrack, Playlist, UserLibraryStore } from "@music/shared-types";
import { applyOp, flushOps, loadOutbox, prepareOp, saveOutbox, type OutboxOp } from "./offline-outbox";
import { syncPlatform } from "./platform";

/** How long one load's playlists and likes requests share a fetch. */
const SHARED_LOAD_MS = 1000;

function isOffline(error: unknown): boolean {
    return error instanceof ApiError && error.kind === "network";
}

/**
 * Playlists and likes kept on the user's server, shared by every device
 * that uses it.
 *
 * Works offline too: a copy of the last load is kept on this device, and
 * changes made while the server can't be reached are applied to that copy
 * and queued (see `offline-outbox.ts`), then sent by `flush()` once it's
 * back. While anything is queued, new changes queue behind it, so they
 * reach the server in the order they were made.
 */
export class ServerUserLibraryStore implements UserLibraryStore {
    readonly userId: string;
    private readonly serverId: string;
    private readonly client: () => Promise<ApiClient>;
    private readonly cacheKey: string;
    private loading: Promise<Collections> | null = null;
    private flushing: Promise<number> | null = null;

    constructor(serverId: string, client: () => Promise<ApiClient>) {
        this.userId = serverId;
        this.serverId = serverId;
        this.client = client;
        this.cacheKey = `music-server-collections-${serverId}`;
    }

    // ---------- Offline copy ----------

    private saved(): Collections {
        try {
            const raw = syncPlatform().storage.getItem(this.cacheKey);
            return raw ? (JSON.parse(raw) as Collections) : { playlists: [], likes: [] };
        } catch {
            return { playlists: [], likes: [] };
        }
    }

    private save(collections: Collections): Collections {
        try {
            syncPlatform().storage.setItem(this.cacheKey, JSON.stringify(collections));
        } catch {
            // Storage full: only offline browsing is affected.
        }
        return collections;
    }

    private savePlaylist(playlist: Playlist): Playlist {
        const saved = this.saved();
        this.save({
            ...saved,
            playlists: saved.playlists.some(p => p.id === playlist.id)
                ? saved.playlists.map(p => (p.id === playlist.id ? playlist : p))
                : [...saved.playlists, playlist],
        });
        return playlist;
    }

    private saveLikes(likes: LikedTrack[]): LikedTrack[] {
        this.save({ ...this.saved(), likes });
        return likes;
    }

    /** Changes waiting for the server. */
    pending(): number {
        return loadOutbox(this.serverId).length;
    }

    /** Applies `op` to the copy and queues it. */
    private queue(op: OutboxOp): Collections {
        const prepared = prepareOp(op);
        const updated = this.save(applyOp(this.saved(), prepared));
        saveOutbox(this.serverId, [...loadOutbox(this.serverId), prepared]);
        this.loading = null;
        syncPlatform().onOutboxChanged?.();
        return updated;
    }

    /**
     * Sends `op` to the server with `online`; if the server can't be
     * reached, or earlier changes are still queued, queues it instead.
     * Returns the server's answer, or what the copy says after the change.
     */
    private async change<T>(op: OutboxOp, online: (client: ApiClient) => Promise<T>, offline: (copy: Collections) => T): Promise<T> {
        if (this.pending() === 0) {
            try {
                const result = await online(await this.api());
                return result;
            } catch (error) {
                if (!isOffline(error)) throw error;
            }
        }

        return offline(this.queue(op));
    }

    /**
     * Makes the next load ask the server, for changes made around this
     * store (another client's import, say) that a shared load would miss.
     */
    invalidate(): void {
        this.loading = null;
    }

    /**
     * Sends the queued changes. Resolves with how many were sent; stops
     * (keeping the rest) if the connection drops again.
     */
    flush(): Promise<number> {
        this.flushing ??= (async () => {
            const ops = loadOutbox(this.serverId);
            if (ops.length === 0) return 0;

            const result = await flushOps(await this.client(), ops);
            // Changes queued while sending stay behind the unsent ones.
            const queuedMeanwhile = loadOutbox(this.serverId).slice(ops.length);
            saveOutbox(this.serverId, [...result.remaining, ...queuedMeanwhile]);
            this.loading = null;
            return result.done;
        })().finally(() => {
            this.flushing = null;
        });

        return this.flushing;
    }

    /**
     * Both lists from one request (a load asks for both at once), with
     * queued changes applied; the offline copy when the server can't be
     * reached.
     */
    private async collections(): Promise<Collections> {
        if (!this.loading) {
            this.loading = (async () => {
                try {
                    const fetched = await (await this.client()).collections();
                    // Not yet sent: still shown.
                    const withPending = loadOutbox(this.serverId).reduce(
                        (copy, op) => {
                            try {
                                return applyOp(copy, op);
                            } catch {
                                return copy;
                            }
                        },
                        fetched
                    );
                    return this.save(withPending);
                } catch (error) {
                    if (isOffline(error)) return this.saved();
                    throw error;
                }
            })();

            const loading = this.loading;
            void loading.catch(() => {}).finally(() =>
                setTimeout(() => {
                    if (this.loading === loading) this.loading = null;
                }, SHARED_LOAD_MS)
            );
        }

        return this.loading;
    }

    private async api(): Promise<ApiClient> {
        // A change means the next load must ask the server again.
        this.loading = null;
        return this.client();
    }

    private static playlist(copy: Collections, id: string): Playlist {
        const playlist = copy.playlists.find(p => p.id === id);
        if (!playlist) throw new ApiError("notFound", "No such playlist.");
        return playlist;
    }

    // ---------- UserLibraryStore ----------

    async listPlaylists(): Promise<Playlist[]> {
        return (await this.collections()).playlists;
    }

    async createPlaylist(name: string, description?: string): Promise<Playlist> {
        // Chosen here, so a playlist made offline keeps its id on the server.
        const id = syncPlatform().uuid();

        return this.change(
            { kind: "createPlaylist", id, name, description },
            async client => this.savePlaylist(await client.createPlaylist(name, description, id)),
            copy => ServerUserLibraryStore.playlist(copy, id)
        );
    }

    async renamePlaylist(playlistId: string, name: string): Promise<Playlist> {
        return this.change(
            { kind: "renamePlaylist", playlistId, name },
            async client => this.savePlaylist(await client.renamePlaylist(playlistId, name)),
            copy => ServerUserLibraryStore.playlist(copy, playlistId)
        );
    }

    async deletePlaylist(playlistId: string): Promise<void> {
        await this.change(
            { kind: "deletePlaylist", playlistId },
            async client => {
                await client.deletePlaylist(playlistId);
                const saved = this.saved();
                this.save({ ...saved, playlists: saved.playlists.filter(p => p.id !== playlistId) });
            },
            () => undefined
        );
    }

    async addTracks(playlistId: string, trackIds: string[]): Promise<Playlist> {
        return this.change(
            { kind: "addTracks", playlistId, trackIds, entryIds: [] },
            async client => this.savePlaylist(await client.addTracks(playlistId, trackIds)),
            copy => ServerUserLibraryStore.playlist(copy, playlistId)
        );
    }

    async removeEntry(playlistId: string, entryId: string): Promise<Playlist> {
        return this.change(
            { kind: "removeEntry", playlistId, entryId },
            async client => this.savePlaylist(await client.removeEntry(playlistId, entryId)),
            copy => ServerUserLibraryStore.playlist(copy, playlistId)
        );
    }

    async moveEntry(playlistId: string, entryId: string, toIndex: number): Promise<Playlist> {
        return this.change(
            { kind: "moveEntry", playlistId, entryId, toIndex },
            async client => this.savePlaylist(await client.moveEntry(playlistId, entryId, toIndex)),
            copy => ServerUserLibraryStore.playlist(copy, playlistId)
        );
    }

    async listLikedTracks(): Promise<LikedTrack[]> {
        return (await this.collections()).likes;
    }

    async setLiked(trackId: string, liked: boolean): Promise<LikedTrack[]> {
        return this.change(
            { kind: "setLiked", trackId, liked },
            async client => this.saveLikes(await client.setLiked(trackId, liked)),
            copy => copy.likes
        );
    }

    /** Changes when a song was liked: that's what orders Liked Songs. */
    async setLikedAt(trackId: string, likedAt: string): Promise<LikedTrack[]> {
        return this.change(
            { kind: "setLikedAt", trackId, likedAt },
            async client => this.saveLikes(await client.setLikedAt(trackId, likedAt)),
            copy => copy.likes
        );
    }

    async likeTracks(likes: LikedTrack[]): Promise<LikedTrack[]> {
        return this.change(
            { kind: "likeTracks", likes },
            async client => this.saveLikes(await client.importLikes(likes)),
            copy => copy.likes
        );
    }

    replaceTrackId(oldId: string, newId: string): Promise<boolean> {
        return this.replaceTrackIds(new Map([[oldId, newId]]));
    }

    async replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<boolean> {
        return this.change(
            { kind: "replaceTrackIds", changes: [...changes] },
            client => client.replaceTrackIds(changes),
            () => true
        );
    }
}
