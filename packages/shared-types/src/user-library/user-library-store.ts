import type { LikedTrack, Playlist } from "../playlist/playlist";

/**
 * A user's personal collections: playlists and liked tracks.
 *
 * Every method is async and granular so the UI never depends on how data is
 * stored. The desktop app currently backs this with a local JSON file; a
 * server-backed implementation can replace it without UI changes.
 *
 * Implementations return fresh objects; callers must not mutate them.
 */
export interface UserLibraryStore {
    readonly userId: string;

    listPlaylists(): Promise<Playlist[]>;
    createPlaylist(name: string, description?: string): Promise<Playlist>;
    renamePlaylist(playlistId: string, name: string): Promise<Playlist>;
    deletePlaylist(playlistId: string): Promise<void>;
    /** Appends tracks in order. Duplicates are allowed. */
    addTracks(playlistId: string, trackIds: string[]): Promise<Playlist>;
    removeEntry(playlistId: string, entryId: string): Promise<Playlist>;
    /**
     * Moves an entry so it ends up at `toIndex` in the resulting order
     * (clamped into range).
     */
    moveEntry(playlistId: string, entryId: string, toIndex: number): Promise<Playlist>;

    listLikedTracks(): Promise<LikedTrack[]>;
    setLiked(trackId: string, liked: boolean): Promise<LikedTrack[]>;
    /** Changes when a song was liked, which is what orders Liked Songs. */
    setLikedAt(trackId: string, likedAt: string): Promise<LikedTrack[]>;
    /** Likes many tracks at once (e.g. an import), keeping their given
     *  `likedAt`. Tracks that are already liked are left as they are. */
    likeTracks(likes: LikedTrack[]): Promise<LikedTrack[]>;

    /**
     * Points every playlist entry and like for `oldId` at `newId` instead,
     * keeping their positions and dates (a song whose file moved, or a
     * deleted song downloaded again). Resolves to whether anything changed.
     */
    replaceTrackId(oldId: string, newId: string): Promise<boolean>;

    /**
     * {@link replaceTrackId} for many tracks at once (e.g. migrating every id
     * to a new scheme), as one write. Maps old ids to new ids.
     */
    replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<boolean>;
}
