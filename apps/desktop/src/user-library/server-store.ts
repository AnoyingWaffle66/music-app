import { ApiError, type ApiClient, type Collections } from "@music/api-client";
import type { LikedTrack, Playlist, UserLibraryStore } from "@music/shared-types";

/** How long one load's playlists and likes requests share a fetch. */
const SHARED_LOAD_MS = 1000;

/**
 * Playlists and likes kept on the paired server, shared by every device
 * paired with it.
 *
 * A copy of the last successful load is kept on this device, so playlists
 * can still be browsed (not changed) while the server can't be reached.
 */
export class ServerUserLibraryStore implements UserLibraryStore {
    readonly userId: string;
    private readonly client: () => Promise<ApiClient>;
    private readonly cacheKey: string;
    private loading: Promise<Collections> | null = null;

    constructor(serverId: string, client: () => Promise<ApiClient>) {
        this.userId = serverId;
        this.client = client;
        this.cacheKey = `music-server-collections-${serverId}`;
    }

    // ---------- Offline copy ----------

    private saved(): Collections | null {
        try {
            const raw = localStorage.getItem(this.cacheKey);
            return raw ? (JSON.parse(raw) as Collections) : null;
        } catch {
            return null;
        }
    }

    private save(update: (saved: Collections) => Collections): void {
        try {
            const next = update(this.saved() ?? { playlists: [], likes: [] });
            localStorage.setItem(this.cacheKey, JSON.stringify(next));
        } catch {
            // Storage full: only offline browsing is affected.
        }
    }

    private savePlaylist(playlist: Playlist): Playlist {
        this.save(saved => ({
            ...saved,
            playlists: saved.playlists.some(p => p.id === playlist.id)
                ? saved.playlists.map(p => (p.id === playlist.id ? playlist : p))
                : [...saved.playlists, playlist],
        }));
        return playlist;
    }

    private saveLikes(likes: LikedTrack[]): LikedTrack[] {
        this.save(saved => ({ ...saved, likes }));
        return likes;
    }

    /**
     * Both lists from one request (a load asks for both at once), falling
     * back to the offline copy when the server can't be reached.
     */
    private async collections(): Promise<Collections> {
        if (!this.loading) {
            this.loading = (async () => {
                try {
                    const collections = await (await this.client()).collections();
                    this.save(() => collections);
                    return collections;
                } catch (error) {
                    const saved = this.saved();
                    if (error instanceof ApiError && error.kind === "network" && saved) return saved;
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

    // ---------- UserLibraryStore ----------

    async listPlaylists(): Promise<Playlist[]> {
        return (await this.collections()).playlists;
    }

    async createPlaylist(name: string, description?: string): Promise<Playlist> {
        return this.savePlaylist(await (await this.api()).createPlaylist(name, description));
    }

    async renamePlaylist(playlistId: string, name: string): Promise<Playlist> {
        return this.savePlaylist(await (await this.api()).renamePlaylist(playlistId, name));
    }

    async deletePlaylist(playlistId: string): Promise<void> {
        await (await this.api()).deletePlaylist(playlistId);
        this.save(saved => ({ ...saved, playlists: saved.playlists.filter(p => p.id !== playlistId) }));
    }

    async addTracks(playlistId: string, trackIds: string[]): Promise<Playlist> {
        return this.savePlaylist(await (await this.api()).addTracks(playlistId, trackIds));
    }

    async removeEntry(playlistId: string, entryId: string): Promise<Playlist> {
        return this.savePlaylist(await (await this.api()).removeEntry(playlistId, entryId));
    }

    async moveEntry(playlistId: string, entryId: string, toIndex: number): Promise<Playlist> {
        return this.savePlaylist(await (await this.api()).moveEntry(playlistId, entryId, toIndex));
    }

    async listLikedTracks(): Promise<LikedTrack[]> {
        return (await this.collections()).likes;
    }

    async setLiked(trackId: string, liked: boolean): Promise<LikedTrack[]> {
        return this.saveLikes(await (await this.api()).setLiked(trackId, liked));
    }

    async likeTracks(likes: LikedTrack[]): Promise<LikedTrack[]> {
        return this.saveLikes(await (await this.api()).importLikes(likes));
    }

    replaceTrackId(oldId: string, newId: string): Promise<boolean> {
        return this.replaceTrackIds(new Map([[oldId, newId]]));
    }

    async replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<boolean> {
        return (await this.api()).replaceTrackIds(changes);
    }
}
