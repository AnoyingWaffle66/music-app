import type { LikedTrack, Playlist, Track, UserLibraryStore } from "@music/shared-types";

/**
 * Peer mode: playlists, likes and the deleted list live in each device's
 * change log (crates/music-peer), which devices on the same network swap.
 * Every change here is one command to that log; the answer is the state
 * after it, so nothing is kept on this side.
 */

/** The commands the log takes (crates/music-peer/src/store.rs `Command`). */
export type PeerCommand =
    | { type: "createPlaylist"; name: string; description?: string; id?: string }
    | { type: "renamePlaylist"; playlistId: string; name: string }
    | { type: "deletePlaylist"; playlistId: string }
    | { type: "addTracks"; playlistId: string; trackIds: string[] }
    | { type: "removeEntry"; playlistId: string; entryId: string }
    | { type: "moveEntry"; playlistId: string; entryId: string; toIndex: number }
    | { type: "setLiked"; trackId: string; liked: boolean }
    | { type: "setLikedAt"; trackId: string; likedAt: string }
    | { type: "likeTracks"; likes: LikedTrack[] }
    | { type: "replaceTrackIds"; changes: Record<string, string> }
    | { type: "deleteSongs"; tracks: Track[] }
    | { type: "restoreSongs"; trackIds: string[] };

/** A song on the deleted list: the track as it was listed, and when. */
export type PeerDeletedSong = Track & { deletedAt: string };

export interface PeerLibraryDocument {
    playlists: Playlist[];
    likedTracks: LikedTrack[];
    deletedSongs: PeerDeletedSong[];
}

/** How the app reaches the log: Tauri commands, or music-core over JNI. */
export interface PeerLibrary {
    run<T>(command: PeerCommand): Promise<T>;
    document(): Promise<PeerLibraryDocument>;
}

export class PeerUserLibraryStore implements UserLibraryStore {
    readonly userId = "local";

    constructor(private readonly library: PeerLibrary) {}

    async listPlaylists(): Promise<Playlist[]> {
        return (await this.library.document()).playlists;
    }

    createPlaylist(name: string, description?: string): Promise<Playlist> {
        return this.library.run({ type: "createPlaylist", name, ...(description ? { description } : {}) });
    }

    renamePlaylist(playlistId: string, name: string): Promise<Playlist> {
        return this.library.run({ type: "renamePlaylist", playlistId, name });
    }

    async deletePlaylist(playlistId: string): Promise<void> {
        await this.library.run({ type: "deletePlaylist", playlistId });
    }

    addTracks(playlistId: string, trackIds: string[]): Promise<Playlist> {
        return this.library.run({ type: "addTracks", playlistId, trackIds });
    }

    removeEntry(playlistId: string, entryId: string): Promise<Playlist> {
        return this.library.run({ type: "removeEntry", playlistId, entryId });
    }

    moveEntry(playlistId: string, entryId: string, toIndex: number): Promise<Playlist> {
        return this.library.run({ type: "moveEntry", playlistId, entryId, toIndex });
    }

    async listLikedTracks(): Promise<LikedTrack[]> {
        return (await this.library.document()).likedTracks;
    }

    setLiked(trackId: string, liked: boolean): Promise<LikedTrack[]> {
        return this.library.run({ type: "setLiked", trackId, liked });
    }

    /** Changes when a song was liked (reordering Liked Songs). */
    setLikedAt(trackId: string, likedAt: string): Promise<LikedTrack[]> {
        return this.library.run({ type: "setLikedAt", trackId, likedAt });
    }

    likeTracks(likes: LikedTrack[]): Promise<LikedTrack[]> {
        return this.library.run({ type: "likeTracks", likes });
    }

    replaceTrackId(oldId: string, newId: string): Promise<boolean> {
        return this.replaceTrackIds(new Map([[oldId, newId]]));
    }

    replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<boolean> {
        return this.library.run({ type: "replaceTrackIds", changes: Object.fromEntries(changes) });
    }

    /** The deleted list, newest first. */
    async deletedSongs(): Promise<PeerDeletedSong[]> {
        return (await this.library.document()).deletedSongs;
    }

    deleteSongs(tracks: Track[]): Promise<PeerDeletedSong[]> {
        return this.library.run({ type: "deleteSongs", tracks });
    }

    restoreSongs(trackIds: string[]): Promise<PeerDeletedSong[]> {
        return this.library.run({ type: "restoreSongs", trackIds });
    }
}
