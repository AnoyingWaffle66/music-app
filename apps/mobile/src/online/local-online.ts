import type { DownloadUpdate, OnlineSource, OnlineTrack, Track } from "@music/shared-types";
import * as Core from "../../modules/music-core";
import { replaceTrackId } from "../library/collections-store";
import { confirmMusicFolder, folderPath } from "../library/folder";
import { rescanFolder } from "../library/library-store";
import { readJson, writeJson } from "../platform/storage";
import { serverClient, useSession } from "../server/session";
import { settings } from "../settings";

/**
 * Where online search, previews and downloads run, as on the desktop
 * (apps/desktop/src/online/online-api.ts): on the server while it's
 * connected, so songs land in its library; otherwise on the phone, with
 * music-core and the yt-dlp the app ships, into the music folder (uploaded
 * to the server once it's reached).
 */

/** The server is joined and reachable now. */
export function usingServer(): boolean {
    return settings().server !== null && useSession.getState().status.kind === "online";
}

/** From `source`, or (null) Deezer falling back to MusicBrainz. */
export async function onlineSearch(query: string, source: OnlineSource | null): Promise<OnlineTrack[]> {
    const server = usingServer();
    const results = server
        ? await (await serverClient()).onlineSearch(query, source)
        : await Core.call<OnlineTrack[]>("search", { query, source });

    // A server or app build from before the source could be picked ignores it
    // and answers from Deezer: say so rather than show those as the picked source's.
    if (source && results.some(result => result.source !== source)) {
        const name = SOURCE_NAMES[source];
        throw new Core.CoreError("search", {
            kind: "other",
            message: server
                ? `The server can't search ${name} yet. Update it, then try again.`
                : `This app can't search ${name} yet. Update it, then try again.`,
        });
    }

    return results;
}

const SOURCE_NAMES: Record<OnlineSource, string> = { deezer: "Deezer", musicbrainz: "MusicBrainz" };

/** A fresh preview link for a search result (they expire). */
export async function onlinePreviewUrl(recordingId: string): Promise<string | null> {
    if (usingServer()) return (await serverClient()).onlinePreviewUrl(recordingId);
    return Core.call<string | null>("previewUrl", { recordingId });
}

/** The online recording for a song known by title and artist (Spotify imports). */
export async function onlineMatch(
    title: string,
    artist: string,
    isrc: string | null,
    lengthMs: number | null,
): Promise<OnlineTrack | null> {
    return Core.call<OnlineTrack | null>("match", { title, artist, isrc, lengthMs });
}

/**
 * Where downloads made on the phone go: the music folder, once the user
 * has confirmed it and the app may save songs there.
 */
async function downloadFolder(): Promise<string> {
    const before = settings().musicFolder;
    const folder = await confirmMusicFolder();
    if (folder !== before) await rescanFolder();
    return folder;
}

/** Ids of downloads running on the phone, which the server doesn't list. */
const localJobs = new Set<string>();

export function isLocalJob(jobId: string): boolean {
    return localJobs.has(jobId);
}

/** Starts a download and returns its job id; progress arrives as updates. */
export async function startOnlineDownload(track: OnlineTrack, sourceUrl: string | null): Promise<string> {
    if (usingServer()) return (await serverClient()).startDownload(track, sourceUrl);
    const jobId = await Core.call<string>("startDownload", { track, musicFolder: await downloadFolder(), sourceUrl });
    localJobs.add(jobId);
    return jobId;
}

/** The server's recent download jobs, to catch up on events missed while away. */
export async function serverDownloads(): Promise<(DownloadUpdate & { onlineTrack?: OnlineTrack })[]> {
    return (await serverClient()).downloads();
}

/** Whether the job was still there to cancel. */
export async function cancelOnlineDownload(jobId: string): Promise<boolean> {
    // Jobs from the phone have ids the server doesn't know, and back.
    const local = await Core.call<boolean>("cancelDownload", { jobId }).catch(() => false);
    if (local || !usingServer()) return local;
    return (await serverClient()).cancelDownload(jobId);
}

/**
 * Replaces a song's audio from a YouTube link. On the server it runs
 * there; a song in the music folder is re-downloaded on the phone, then
 * playlists and likes follow it to its new id.
 */
export async function redownloadSong(track: Track, url: string): Promise<"phone" | "server"> {
    const path = folderPath(track.id);
    if (!path || (usingServer() && !track.uri.startsWith("/"))) {
        await (await serverClient()).redownload(track.id, url);
        return "server";
    }

    const musicFolder = await downloadFolder();
    await Core.call("redownloadPrepare", { trackId: track.id, path, url, musicFolder });
    const result = await Core.call<{ track: Track; oldId: string }>("redownloadCommit", { trackId: track.id, path });
    if (result.track.id !== result.oldId) await replaceTrackId(result.oldId, result.track.id);
    await Core.scanFiles([result.track.uri]).catch(() => []);
    await rescanFolder();
    return "phone";
}

export async function cancelSongRedownload(trackId: string): Promise<void> {
    const local = await Core.call<boolean>("cancelRedownload", { trackId }).catch(() => false);
    if (!local && usingServer()) await (await serverClient()).cancelRedownload(trackId);
}

const UPDATE_KEY = "music-ytdlp-updated";
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Updates yt-dlp at most once a day, as the desktop does: YouTube changes often. */
async function updateYtDlpDaily(): Promise<void> {
    const last = readJson<number>(UPDATE_KEY, 0);
    if (Date.now() - last < UPDATE_INTERVAL_MS) return;
    try {
        await Core.start();
        await Core.updateYtDlp();
        writeJson(UPDATE_KEY, Date.now());
    } catch (error) {
        console.warn(`Couldn't update yt-dlp: ${error}`);
    }
}

type Listener<T> = (update: T) => void;
const downloadListeners = new Set<Listener<DownloadUpdate>>();
const redownloadListeners = new Set<Listener<{ trackId: string; state: string; progress?: number | null }>>();

/** Phone downloads' progress, shaped like the server's `download` events. */
export function onLocalDownload(listener: Listener<DownloadUpdate>): () => void {
    downloadListeners.add(listener);
    return () => downloadListeners.delete(listener);
}

export function onLocalRedownload(listener: Listener<{ trackId: string; state: string; progress?: number | null }>): () => void {
    redownloadListeners.add(listener);
    return () => redownloadListeners.delete(listener);
}

let started = false;

/** Listens to music-core's progress and keeps yt-dlp fresh. Once, at app start. */
export function startOnline(): void {
    if (started) return;
    started = true;

    Core.onDownload<DownloadUpdate>(update => {
        localJobs.add(update.jobId);
        downloadListeners.forEach(listener => listener(update));
        if (update.state === "done") {
            // Into Android's media index, and the library.
            void Core.scanFiles([update.track.uri])
                .catch(() => [])
                .then(() => rescanFolder());
        }
    });
    Core.onRedownload<{ trackId: string; state: string; progress?: number | null }>(update =>
        redownloadListeners.forEach(listener => listener(update)),
    );

    setTimeout(() => void updateYtDlpDaily(), 10_000);
}
