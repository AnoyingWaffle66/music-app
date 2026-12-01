import { invoke } from "@tauri-apps/api/core";
import type {
    OnlineTrack,
    SpotifyError,
    SpotifyLibrary,
    SpotifyStatus,
    SpotifyTrack,
    SpotifyTrackSource,
    SpotifyUser,
} from "@music/shared-types";

/** Must match REDIRECT_URI in src-tauri/src/spotify/auth.rs. */
export const SPOTIFY_REDIRECT_URI = "http://127.0.0.1:43821/callback";
export const SPOTIFY_DASHBOARD_URL = "https://developer.spotify.com/dashboard";

export function spotifyStatus(): Promise<SpotifyStatus> {
    return invoke<SpotifyStatus>("spotify_status");
}

/** Opens the login in the browser; resolves once the user approves. */
export function spotifyConnect(clientId: string): Promise<SpotifyUser> {
    return invoke<SpotifyUser>("spotify_connect", { clientId });
}

export function spotifyCancelConnect(): Promise<void> {
    return invoke<void>("spotify_cancel_connect");
}

export function spotifyDisconnect(): Promise<void> {
    return invoke<void>("spotify_disconnect");
}

export function spotifyLibrary(): Promise<SpotifyLibrary> {
    return invoke<SpotifyLibrary>("spotify_library");
}

export function spotifyTracks(source: SpotifyTrackSource): Promise<SpotifyTrack[]> {
    return invoke<SpotifyTrack[]>("spotify_tracks", { source });
}

/** The online track (Deezer or MusicBrainz) for a Spotify track, or null. Rejects with an `OnlineError`. */
export function onlineMatch(track: SpotifyTrack): Promise<OnlineTrack | null> {
    return invoke<OnlineTrack | null>("online_match", {
        title: track.title,
        artist: track.artists[0] ?? "",
        isrc: track.isrc,
        lengthMs: track.durationMs || null,
    });
}

function isSpotifyError(value: unknown): value is SpotifyError {
    return typeof value === "object" && value !== null && "kind" in value;
}

export function describeSpotifyError(error: unknown): string {
    if (!isSpotifyError(error)) return String(error);

    switch (error.kind) {
        case "notConnected":
            return "Not connected to Spotify.";
        case "cancelled":
            return "Login cancelled.";
        default:
            return error.message;
    }
}
