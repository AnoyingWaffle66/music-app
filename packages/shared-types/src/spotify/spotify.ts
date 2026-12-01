/** Mirrors src-tauri/src/spotify/. */

export interface SpotifyUser {
    id: string;
    displayName: string | null;
}

export interface SpotifyStatus {
    connected: boolean;
    clientId: string | null;
    user: SpotifyUser | null;
}

export interface SpotifyPlaylist {
    id: string;
    name: string;
    ownerName: string | null;
    imageUrl: string | null;
    trackCount: number | null;
    /** Spotify only returns tracks of playlists the user owns or collaborates on. */
    importable: boolean;
}

export interface SpotifyLibrary {
    likedCount: number;
    playlists: SpotifyPlaylist[];
}

export interface SpotifyTrack {
    spotifyId: string;
    title: string;
    artists: string[];
    album: string | null;
    durationMs: number;
    isrc: string | null;
    /** When it was liked or added to the playlist (ISO 8601). */
    addedAt: string | null;
}

export type SpotifyTrackSource = { kind: "liked" } | { kind: "playlist"; id: string };

export type SpotifyError =
    | { kind: "notConnected" }
    | { kind: "cancelled" }
    | { kind: "auth" | "forbidden" | "network" | "api"; message: string };
