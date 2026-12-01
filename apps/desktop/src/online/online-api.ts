import { invoke } from "@tauri-apps/api/core";
import type { DownloaderStatus, OnlineError, OnlineTrack } from "@music/shared-types";

/** Matches `DOWNLOAD_EVENT` in src-tauri/src/online/mod.rs. */
export const DOWNLOAD_EVENT = "download:update";

// Loose check for instant feedback; the backend validates for real.
export const YOUTUBE_LINK = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i;

/** Ranked results from Deezer (or MusicBrainz when Deezer fails). Rejects with an `OnlineError`. */
export function onlineSearch(query: string): Promise<OnlineTrack[]> {
    return invoke<OnlineTrack[]>("online_search", { query });
}

/** A fresh preview URL for a Deezer result, or null. Rejects with an `OnlineError`. */
export function onlinePreviewUrl(recordingId: string): Promise<string | null> {
    return invoke<string | null>("online_preview_url", { recordingId });
}

/**
 * Starts a download and returns its job id (or the running job's id).
 * `sourceUrl` downloads that YouTube video instead of searching for a match.
 */
export function startDownload(
    track: OnlineTrack,
    musicFolder: string,
    sourceUrl: string | null = null
): Promise<string> {
    return invoke<string>("start_download", { track, musicFolder, sourceUrl });
}

export function cancelDownload(jobId: string): Promise<boolean> {
    return invoke<boolean>("cancel_download", { jobId });
}

export function downloaderStatus(): Promise<DownloaderStatus> {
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
