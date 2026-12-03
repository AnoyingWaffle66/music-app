import { ApiError, type ApiClient, type SpotifyGrant } from "@music/api-client";
import type {
    OnlineTrack,
    SpotifyError,
    SpotifyLibrary,
    SpotifyStatus,
    SpotifyTrack,
    SpotifyTrackSource,
    SpotifyUser,
} from "@music/shared-types";
import * as Core from "../../modules/music-core";
import { CoreError } from "../../modules/music-core";
import { onlineMatch as matchOnline } from "../online/local-online";
import { serverClient } from "../server/session";
import { settings } from "../settings";

/**
 * Spotify, as on the desktop (apps/desktop/src/spotify/spotify-api.ts):
 * without a server the phone holds the Spotify login and runs imports
 * (music-core); with one, the server does, and the phone only logs in (in
 * the browser) and hands the login over.
 */

/** Register this in the Spotify app's settings (the desktop uses the same). */
export const SPOTIFY_REDIRECT_URI = "http://127.0.0.1:43821/callback";
export const SPOTIFY_DASHBOARD_URL = "https://developer.spotify.com/dashboard";

export function spotifyOnServer(): boolean {
    return settings().server !== null;
}

/** Errors from either side as `SpotifyError`s. */
function asSpotifyError(error: unknown): SpotifyError {
    if (error instanceof CoreError && typeof error.error === "object" && error.error !== null) {
        return error.error as SpotifyError;
    }
    if (error instanceof ApiError) return error.spotify ?? { kind: "network", message: error.message };
    return { kind: "network", message: String(error instanceof Error ? error.message : error) } as SpotifyError;
}

async function onServer<T>(call: (client: ApiClient) => Promise<T>): Promise<T> {
    try {
        return await call(await serverClient());
    } catch (error) {
        throw asSpotifyError(error);
    }
}

async function onPhone<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    try {
        return await Core.call<T>(method, args);
    } catch (error) {
        throw asSpotifyError(error);
    }
}

export function spotifyStatus(): Promise<SpotifyStatus> {
    if (spotifyOnServer()) return onServer(client => client.spotifyStatus());
    return onPhone<SpotifyStatus>("spotifyStatus");
}

/** Opens the login in the browser; resolves once the user approves. */
export async function spotifyConnect(clientId: string): Promise<SpotifyUser> {
    if (spotifyOnServer()) {
        const grant = await onPhone<SpotifyGrant>("spotifyAuthorize", { clientId });
        return onServer(client => client.connectSpotify(grant));
    }
    return onPhone<SpotifyUser>("spotifyConnect", { clientId });
}

export function spotifyCancelConnect(): Promise<void> {
    return onPhone<void>("spotifyCancelConnect");
}

export function spotifyDisconnect(): Promise<void> {
    if (spotifyOnServer()) return onServer(client => client.disconnectSpotify());
    return onPhone<void>("spotifyDisconnect");
}

export function spotifyLibrary(): Promise<SpotifyLibrary> {
    if (spotifyOnServer()) return onServer(client => client.spotifyLibrary());
    return onPhone<SpotifyLibrary>("spotifyLibrary");
}

/** The songs of a playlist or Liked Songs (local imports only). */
export function spotifyTracks(source: SpotifyTrackSource): Promise<SpotifyTrack[]> {
    return onPhone<SpotifyTrack[]>("spotifyTracks", { source });
}

/** The online track (Deezer or MusicBrainz) for a Spotify track, or null. */
export function onlineMatch(track: SpotifyTrack): Promise<OnlineTrack | null> {
    return matchOnline(track.title, track.artists[0] ?? "", track.isrc ?? null, track.durationMs || null);
}

export function describeSpotifyError(error: unknown): string {
    const spotify = typeof error === "object" && error !== null && "kind" in error ? (error as SpotifyError) : null;
    if (!spotify) return String(error instanceof Error ? error.message : error);
    switch (spotify.kind) {
        case "notConnected":
            return "Not connected to Spotify.";
        case "cancelled":
            return "Login cancelled.";
        default:
            return "message" in spotify && spotify.message ? spotify.message : spotify.kind;
    }
}
