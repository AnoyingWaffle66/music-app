/**
 * One slot in a playlist. The same track may appear more than once, so each
 * entry carries its own id to tell duplicates apart (e.g. for removal).
 */
export interface PlaylistEntry {
    entryId: string;
    trackId: string;
    /** ISO 8601 timestamp. */
    addedAt: string;
}

export interface Playlist {
    /** Globally unique (UUID) so playlists can later sync to a server. */
    id: string;
    /** The user who owns the playlist. "local" until accounts exist. */
    ownerId: string;
    name: string;
    description?: string;
    /** ISO 8601 timestamps. */
    createdAt: string;
    updatedAt: string;
    entries: PlaylistEntry[];
}

export interface LikedTrack {
    trackId: string;
    /** ISO 8601 timestamp. */
    likedAt: string;
}
