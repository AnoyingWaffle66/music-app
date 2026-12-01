import type { Track } from "../track/track";

/**
 * Online search (Deezer, falling back to MusicBrainz) and download (yt-dlp) contract. Mirrors
 * `apps/desktop/src-tauri/src/online/`; a server-backed implementation can
 * provide the same shapes later.
 */

export interface OnlineArtist {
    id: string;
    name: string;
}

/** Where a search result came from. */
export type OnlineSource = "deezer" | "musicbrainz";

export interface OnlineRelease {
    id: string;
    title: string;
    /** MusicBrainz only. */
    releaseGroupId: string | null;
    /** "YYYY", "YYYY-MM" or "YYYY-MM-DD". */
    date: string | null;
    trackNumber: number | null;
    trackCount: number | null;
    discNumber: number | null;
    albumArtist: string | null;
    primaryType: string | null;
}

/** A search result: a recording plus its representative release. */
export interface OnlineTrack {
    source: OnlineSource;
    /** Unique across sources: a MusicBrainz recording id or "deezer:<id>". */
    recordingId: string;
    title: string;
    /** Display string, e.g. "Daft Punk feat. Pharrell Williams & Nile Rodgers". */
    artistCredit: string;
    artists: OnlineArtist[];
    /** Tells versions apart: "explicit", "clean", "radio edit", … */
    disambiguation: string | null;
    lengthMs: number | null;
    isrc: string | null;
    release: OnlineRelease | null;
    /** Thumbnail; may 404 when the album has no art. */
    coverUrl: string | null;
    /** 30-second MP3 preview (Deezer only). Signed; expires after a while. */
    previewUrl: string | null;
}

export type OnlineError =
    | { kind: "superseded" }
    | { kind: "cancelled" }
    | {
          kind: "busy" | "network" | "tools" | "download" | "other";
          message: string;
      };

/** A YouTube video offered for manual choice when no match was confident. */
export interface VideoCandidate {
    url: string;
    title: string;
    channel: string;
    /** Seconds. */
    duration: number | null;
    thumbnailUrl: string | null;
    /** Match score; null when the duration ruled it out. */
    score: number | null;
}

export type DownloadState =
    | { state: "queued" }
    | { state: "preparing" }
    | { state: "matching" }
    | { state: "downloading"; progress: number | null }
    | { state: "tagging" }
    | { state: "done"; track: Track }
    /** No confident YouTube match: pick a candidate (or paste a link) and start again. */
    | { state: "needsChoice"; candidates: VideoCandidate[] }
    | { state: "failed"; error: OnlineError }
    | { state: "cancelled" };

/** Payload of the `download:update` event. */
export type DownloadUpdate = { jobId: string; recordingId: string } & DownloadState;

export interface DownloaderStatus {
    ytdlpInstalled: boolean;
    ytdlpVersion: string | null;
    /** "deno" | "node" | "bun"; null means some videos may fail. */
    jsRuntime: string | null;
    ffmpeg: boolean;
}
