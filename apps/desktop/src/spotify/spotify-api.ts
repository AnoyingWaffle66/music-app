import { invoke } from "@tauri-apps/api/core";
import { ApiError, type ApiClient, type SpotifyGrant } from "@music/api-client";
import { onlineMatch as matchOnline } from "../online/online-api";
import { loadSettings } from "../settings";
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

/**
 * In server mode the server holds the Spotify login and runs imports; this
 * device only logs in (a browser is needed) and hands the login over.
 */
export function spotifyOnServer(): boolean {
    const settings = loadSettings();
    return settings.libraryMode === "server" && settings.server !== null;
}

/** Runs `call` on the server, turning its errors into `SpotifyError`s. */
async function onServer<T>(call: (client: ApiClient) => Promise<T>): Promise<T> {
    // Lazy: the server session imports stores that import this module.
    const { serverClient } = await import("../server/server-session");

    try {
        return await call(await serverClient());
    } catch (error) {
        if (error instanceof ApiError) {
            const spotify: SpotifyError = error.spotify ?? { kind: "network", message: error.message };
            throw spotify;
        }
        throw error;
    }
}

export function spotifyStatus(): Promise<SpotifyStatus> {
    if (spotifyOnServer()) return onServer(client => client.spotifyStatus());
    return invoke<SpotifyStatus>("spotify_status");
}

/** Opens the login in the browser; resolves once the user approves. */
export async function spotifyConnect(clientId: string): Promise<SpotifyUser> {
    if (spotifyOnServer()) {
        const grant = await invoke<SpotifyGrant>("spotify_authorize", { clientId });
        return onServer(client => client.connectSpotify(grant));
    }

    return invoke<SpotifyUser>("spotify_connect", { clientId });
}

export function spotifyCancelConnect(): Promise<void> {
    return invoke<void>("spotify_cancel_connect");
}

export function spotifyDisconnect(): Promise<void> {
    if (spotifyOnServer()) return onServer(client => client.disconnectSpotify());
    return invoke<void>("spotify_disconnect");
}

export function spotifyLibrary(): Promise<SpotifyLibrary> {
    if (spotifyOnServer()) return onServer(client => client.spotifyLibrary());
    return invoke<SpotifyLibrary>("spotify_library");
}

export function spotifyTracks(source: SpotifyTrackSource): Promise<SpotifyTrack[]> {
    return invoke<SpotifyTrack[]>("spotify_tracks", { source });
}

/** The online track (Deezer or MusicBrainz) for a Spotify track, or null. Rejects with an `OnlineError`. */
export function onlineMatch(track: SpotifyTrack): Promise<OnlineTrack | null> {
    return matchOnline(track.title, track.artists[0] ?? "", track.isrc ?? null, track.durationMs || null);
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
