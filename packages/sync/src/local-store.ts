import { z } from "zod";
import { syncPlatform } from "./platform";
import { moveEntry } from "./reorder";
import type {
    LikedTrack,
    Playlist,
    UserLibraryStore,
} from "@music/shared-types";

/** Bump when the document shape changes, and add a migration in `parse`. */
const DOCUMENT_VERSION = 1;

const playlistEntrySchema = z.object({
    entryId: z.string(),
    trackId: z.string(),
    addedAt: z.string(),
});

const playlistSchema = z.object({
    id: z.string(),
    ownerId: z.string(),
    name: z.string(),
    description: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    entries: z.array(playlistEntrySchema),
});

const likedTrackSchema = z.object({
    trackId: z.string(),
    likedAt: z.string(),
});

const documentSchema = z.object({
    version: z.number(),
    userId: z.string(),
    playlists: z.array(playlistSchema),
    likedTracks: z.array(likedTrackSchema),
});

type UserLibraryDocument = z.infer<typeof documentSchema>;

export class UserLibraryLoadError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "UserLibraryLoadError";
    }
}

function now(): string {
    return new Date().toISOString();
}

function emptyDocument(userId: string): UserLibraryDocument {
    return {
        version: DOCUMENT_VERSION,
        userId,
        playlists: [],
        likedTracks: [],
    };
}

function parse(raw: string, userId: string): UserLibraryDocument {
    let json: unknown;

    try {
        json = JSON.parse(raw);
    } catch (error) {
        throw new UserLibraryLoadError(`Library file is not valid JSON: ${error}`);
    }

    const result = documentSchema.safeParse(json);

    if (!result.success) {
        throw new UserLibraryLoadError(
            `Library file has an unexpected shape: ${result.error.message}`
        );
    }

    if (result.data.version > DOCUMENT_VERSION) {
        throw new UserLibraryLoadError(
            `Library file was written by a newer version of the app (v${result.data.version}).`
        );
    }

    if (result.data.userId !== userId) {
        throw new UserLibraryLoadError(
            `Library file belongs to user "${result.data.userId}", expected "${userId}".`
        );
    }

    return result.data;
}

const clonePlaylist = (playlist: Playlist): Playlist => ({
    ...playlist,
    entries: playlist.entries.map(entry => ({ ...entry })),
});

/**
 * Where the document lives: the desktop reads and writes it through Tauri
 * commands, the phone through music-core over JNI. Both keep it at
 * `<app data>/users/<user id>/library.json`, written atomically.
 */
export interface UserLibraryFile {
    /** The document's text, or null when there is none yet. */
    read(userId: string): Promise<string | null>;
    write(userId: string, contents: string): Promise<void>;
}

/**
 * Stores a user's playlists and likes as one JSON document on disk: this
 * device's own, used while it has no server.
 *
 * The document is loaded once and kept in memory; each mutation updates it and
 * writes the whole document. Writes run one at a time in call order. If a
 * write fails, the in-memory copy is reloaded from disk so it never claims a
 * change that wasn't saved, and the error is rethrown.
 *
 * If the file exists but can't be read, every call rejects with
 * {@link UserLibraryLoadError} and nothing is written, so a corrupt or
 * newer-format file is never overwritten.
 */
export class LocalJsonUserLibraryStore implements UserLibraryStore {
    private document: Promise<UserLibraryDocument> | null = null;
    private writeChain: Promise<unknown> = Promise.resolve();

    constructor(
        readonly userId: string,
        private readonly file: UserLibraryFile
    ) {}

    private async read(): Promise<UserLibraryDocument> {
        const raw = await this.file.read(this.userId);

        return raw === null ? emptyDocument(this.userId) : parse(raw, this.userId);
    }

    private load(): Promise<UserLibraryDocument> {
        this.document ??= this.read();
        return this.document;
    }

    /**
     * Applies `mutate` to the in-memory document and saves it. Mutations are
     * serialized so each one sees the previous one's result.
     */
    private mutate<T>(mutate: (document: UserLibraryDocument) => T): Promise<T> {
        const run = this.writeChain.then(async () => {
            const document = await this.load();
            const result = mutate(document);

            try {
                await this.file.write(this.userId, JSON.stringify(document, null, 2));
            } catch (error) {
                this.document = this.read();
                throw error;
            }

            return result;
        });

        // Keep the chain alive after a failure; the caller still sees it.
        this.writeChain = run.catch(() => undefined);

        return run;
    }

    private static findPlaylist(
        document: UserLibraryDocument,
        playlistId: string
    ): Playlist {
        const playlist = document.playlists.find(p => p.id === playlistId);

        if (!playlist) throw new Error(`Playlist not found: ${playlistId}`);

        return playlist;
    }

    async listPlaylists(): Promise<Playlist[]> {
        await this.writeChain;
        return (await this.load()).playlists.map(clonePlaylist);
    }

    createPlaylist(name: string, description?: string): Promise<Playlist> {
        return this.mutate(document => {
            const timestamp = now();
            const playlist: Playlist = {
                id: syncPlatform().uuid(),
                ownerId: this.userId,
                name,
                ...(description ? { description } : {}),
                createdAt: timestamp,
                updatedAt: timestamp,
                entries: [],
            };

            document.playlists.push(playlist);

            return clonePlaylist(playlist);
        });
    }

    renamePlaylist(playlistId: string, name: string): Promise<Playlist> {
        return this.mutate(document => {
            const playlist = LocalJsonUserLibraryStore.findPlaylist(document, playlistId);

            playlist.name = name;
            playlist.updatedAt = now();

            return clonePlaylist(playlist);
        });
    }

    deletePlaylist(playlistId: string): Promise<void> {
        return this.mutate(document => {
            document.playlists = document.playlists.filter(p => p.id !== playlistId);
        });
    }

    addTracks(playlistId: string, trackIds: string[]): Promise<Playlist> {
        return this.mutate(document => {
            const playlist = LocalJsonUserLibraryStore.findPlaylist(document, playlistId);
            const timestamp = now();

            playlist.entries.push(
                ...trackIds.map(trackId => ({
                    entryId: syncPlatform().uuid(),
                    trackId,
                    addedAt: timestamp,
                }))
            );
            playlist.updatedAt = timestamp;

            return clonePlaylist(playlist);
        });
    }

    removeEntry(playlistId: string, entryId: string): Promise<Playlist> {
        return this.mutate(document => {
            const playlist = LocalJsonUserLibraryStore.findPlaylist(document, playlistId);

            playlist.entries = playlist.entries.filter(e => e.entryId !== entryId);
            playlist.updatedAt = now();

            return clonePlaylist(playlist);
        });
    }

    moveEntry(playlistId: string, entryId: string, toIndex: number): Promise<Playlist> {
        return this.mutate(document => {
            const playlist = LocalJsonUserLibraryStore.findPlaylist(document, playlistId);
            const entries = moveEntry(playlist.entries, entryId, toIndex);

            if (entries !== playlist.entries) {
                playlist.entries = entries;
                playlist.updatedAt = now();
            }

            return clonePlaylist(playlist);
        });
    }

    async listLikedTracks(): Promise<LikedTrack[]> {
        await this.writeChain;
        return (await this.load()).likedTracks.map(like => ({ ...like }));
    }

    setLiked(trackId: string, liked: boolean): Promise<LikedTrack[]> {
        return this.mutate(document => {
            const isLiked = document.likedTracks.some(l => l.trackId === trackId);

            if (liked && !isLiked) {
                document.likedTracks.push({ trackId, likedAt: now() });
            } else if (!liked && isLiked) {
                document.likedTracks = document.likedTracks.filter(
                    l => l.trackId !== trackId
                );
            }

            return document.likedTracks.map(like => ({ ...like }));
        });
    }

    /** Changes when a song was liked (reordering Liked Songs). */
    setLikedAt(trackId: string, likedAt: string): Promise<LikedTrack[]> {
        return this.mutate(document => {
            const like = document.likedTracks.find(l => l.trackId === trackId);
            if (like) like.likedAt = likedAt;
            return document.likedTracks.map(like => ({ ...like }));
        });
    }

    likeTracks(likes: LikedTrack[]): Promise<LikedTrack[]> {
        return this.mutate(document => {
            const liked = new Set(document.likedTracks.map(l => l.trackId));

            for (const like of likes) {
                if (liked.has(like.trackId)) continue;
                liked.add(like.trackId);
                document.likedTracks.push({ ...like });
            }

            return document.likedTracks.map(like => ({ ...like }));
        });
    }

    replaceTrackId(oldId: string, newId: string): Promise<boolean> {
        return this.replaceTrackIds(new Map([[oldId, newId]]));
    }

    replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<boolean> {
        return this.mutate(document => {
            const newIdOf = (id: string) => {
                const newId = changes.get(id);
                return newId !== undefined && newId !== id ? newId : null;
            };

            let changed = false;

            for (const playlist of document.playlists) {
                for (const entry of playlist.entries) {
                    const newId = newIdOf(entry.trackId);
                    if (newId === null) continue;
                    entry.trackId = newId;
                    changed = true;
                }
            }

            // A song liked under both ids keeps one like, the earliest seen.
            const liked = new Set<string>();
            const likedTracks: LikedTrack[] = [];

            for (const like of document.likedTracks) {
                const newId = newIdOf(like.trackId);
                const trackId = newId ?? like.trackId;

                if (newId !== null) changed = true;
                if (liked.has(trackId)) continue;

                liked.add(trackId);
                likedTracks.push(newId === null ? like : { ...like, trackId });
            }

            document.likedTracks = likedTracks;

            return changed;
        });
    }
}
