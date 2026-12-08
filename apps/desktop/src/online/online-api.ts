import { invoke } from "@tauri-apps/api/core";
import { ApiError, type ApiClient } from "@music/api-client";
import type { DownloaderStatus, OnlineError, OnlineSource, OnlineTrack } from "@music/shared-types";
import { hasServer } from "../settings";
import { isConnected } from "../server/server-session";

/**
 * With a server that's connected, search and downloads run on the server
 * (into its library); otherwise in this app (offline downloads go into the
 * music folder and sync up later). Either way failures reject with an
 * `OnlineError`, so callers don't care which.
 */
function usingServer(): boolean {
    return hasServer() && isConnected();
}

/** Runs `call` on the server, turning its errors into `OnlineError`s. */
async function onServer<T>(call: (client: ApiClient) => Promise<T>): Promise<T> {
    // Lazy: the server session imports stores that import this module.
    const { serverClient } = await import("../server/server-session");

    try {
        return await call(await serverClient());
    } catch (error) {
        if (error instanceof ApiError) {
            const online: OnlineError = error.online ?? { kind: "network", message: error.message };
            throw online;
        }
        throw error;
    }
}

/** Matches `DOWNLOAD_EVENT` in src-tauri/src/online/mod.rs. */
export const DOWNLOAD_EVENT = "download:update";

// Loose check for instant feedback; the backend validates for real.
export const YOUTUBE_LINK = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i;

/**
 * Ranked results from `source`, or (null) from Deezer, or MusicBrainz when
 * Deezer fails or finds nothing. Rejects with an `OnlineError`.
 */
export async function onlineSearch(query: string, source: OnlineSource | null = null): Promise<OnlineTrack[]> {
    const server = usingServer();
    const results = server
        ? await onServer(client => client.onlineSearch(query, source))
        : await invoke<OnlineTrack[]>("online_search", { query, source });

    // A server from before the source could be picked ignores it and answers
    // from Deezer: say so rather than show those results as the picked source's.
    if (source && results.some(result => result.source !== source)) {
        const error: OnlineError = {
            kind: "other",
            message: server
                ? `The server can't search ${SOURCE_NAMES[source]} yet. Update it, then try again.`
                : `This app can't search ${SOURCE_NAMES[source]} yet. Restart it, then try again.`,
        };
        throw error;
    }

    return results;
}

const SOURCE_NAMES: Record<OnlineSource, string> = { deezer: "Deezer", musicbrainz: "MusicBrainz" };

/**
 * The online track for a song known by title/artist (ISRC and length help),
 * or null when nothing matches confidently. Rejects with an `OnlineError`.
 */
export function onlineMatch(
    title: string,
    artist: string,
    isrc: string | null,
    lengthMs: number | null
): Promise<OnlineTrack | null> {
    if (usingServer()) return onServer(client => client.onlineMatch(title, artist, isrc, lengthMs));
    return invoke<OnlineTrack | null>("online_match", { title, artist, isrc, lengthMs });
}

/** A fresh preview URL for a Deezer result, or null. Rejects with an `OnlineError`. */
export function onlinePreviewUrl(recordingId: string): Promise<string | null> {
    if (usingServer()) return onServer(client => client.onlinePreviewUrl(recordingId));
    return invoke<string | null>("online_preview_url", { recordingId });
}

/**
 * Starts a download and returns its job id (or the running job's id): into
 * the server's library in server mode, else into `musicFolder`. `sourceUrl`
 * downloads that YouTube video instead of searching for a match.
 */
export function startDownload(
    track: OnlineTrack,
    musicFolder: string | null,
    sourceUrl: string | null = null
): Promise<string> {
    if (usingServer()) return onServer(client => client.startDownload(track, sourceUrl));
    return invoke<string>("start_download", { track, musicFolder, sourceUrl });
}

export function cancelDownload(jobId: string): Promise<boolean> {
    if (usingServer()) return onServer(client => client.cancelDownload(jobId));
    return invoke<boolean>("cancel_download", { jobId });
}

export function downloaderStatus(): Promise<DownloaderStatus> {
    if (usingServer()) return onServer(client => client.tools());
    return invoke<DownloaderStatus>("downloader_status");
}

export function isOnlineError(value: unknown): value is OnlineError {
    return typeof value === "object" && value !== null && "kind" in value;
}

/** A short message for the UI. */
export function describeOnlineError(error: unknown): string {
    if (!isOnlineError(error)) return String(error);

    switch (error.kind) {
        case "superseded":
            return "Search replaced by a newer one.";
        case "cancelled":
            return "Cancelled.";
        default:
            return error.message;
    }
}
