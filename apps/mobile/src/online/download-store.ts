import { create } from "zustand";
import type { DownloadUpdate, OnlineError, OnlineTrack, Track, VideoCandidate } from "@music/shared-types";
import { serverClient } from "../server/session";
import { notify } from "../ui/toast-store";
import { describeOnlineError } from "./online-search";

/**
 * Songs being downloaded into the server's library (yt-dlp on the server).
 * The server reports progress as `download` events, for downloads started
 * here or anywhere else (the desktop, a Spotify import); finished and
 * cancelled ones leave the list.
 */

export type JobState = "queued" | "preparing" | "matching" | "downloading" | "tagging" | "needsChoice" | "failed";

export interface DownloadJob {
    track: OnlineTrack;
    /** null until the server has accepted it. */
    jobId: string | null;
    state: JobState;
    /** 0–1 while downloading, when the size is known. */
    progress: number | null;
    error: string | null;
    /** No confident YouTube match: pick one of these (or paste a link). */
    candidates: VideoCandidate[];
}

export interface RedownloadJob {
    trackId: string;
    title: string;
    phase: "preparing" | "downloading" | "replacing";
    progress: number | null;
}

interface DownloadState {
    /** By `OnlineTrack.recordingId`. */
    jobs: Record<string, DownloadJob>;
    /** By the song's (old) track id. */
    redownloads: Record<string, RedownloadJob>;
}

export const useDownloads = create<DownloadState>(() => ({ jobs: {}, redownloads: {} }));

const idle = { progress: null, error: null, candidates: [] as VideoCandidate[] };

function setJob(recordingId: string, job: DownloadJob | null): void {
    useDownloads.setState(state => {
        const jobs = { ...state.jobs };
        if (job) jobs[recordingId] = job;
        else delete jobs[recordingId];
        return { jobs };
    });
}

function setRedownload(trackId: string, job: RedownloadJob | null): void {
    useDownloads.setState(state => {
        const redownloads = { ...state.redownloads };
        if (job) redownloads[trackId] = job;
        else delete redownloads[trackId];
        return { redownloads };
    });
}

/** Over, and can be started again. */
export function isRestartable(job: DownloadJob): boolean {
    return job.state === "failed" || job.state === "needsChoice";
}

/** Downloads into the server's library; `sourceUrl` skips matching and takes that video. */
export async function startDownload(track: OnlineTrack, sourceUrl: string | null = null): Promise<void> {
    const existing = useDownloads.getState().jobs[track.recordingId];
    if (existing && !isRestartable(existing)) return;

    // "Queued" at once; the server's events take over from here.
    setJob(track.recordingId, { ...idle, track, jobId: null, state: "queued" });
    try {
        const jobId = await (await serverClient()).startDownload(track, sourceUrl);
        const job = useDownloads.getState().jobs[track.recordingId];
        // It may already have finished.
        if (job && job.jobId === null) setJob(track.recordingId, { ...job, jobId });
    } catch (error) {
        setJob(track.recordingId, { ...idle, track, jobId: null, state: "failed", error: describeOnlineError(error) });
    }
}

export function cancelDownload(recordingId: string): void {
    const job = useDownloads.getState().jobs[recordingId];
    if (!job) return;
    if (isRestartable(job) || !job.jobId) {
        setJob(recordingId, null);
        return;
    }
    const jobId = job.jobId;
    void serverClient()
        .then(client => client.cancelDownload(jobId))
        .then(found => {
            // The server had already forgotten it.
            if (!found) setJob(recordingId, null);
        })
        .catch(error => notify(`Couldn't cancel: ${describeOnlineError(error)}`));
}

/** Clears finished-with-an-error rows. */
export function clearFailed(): void {
    useDownloads.setState(state => ({
        jobs: Object.fromEntries(Object.entries(state.jobs).filter(([, job]) => !isRestartable(job))),
    }));
}

function describe(error: OnlineError | undefined): string {
    if (!error) return "The download failed.";
    if (error.kind === "cancelled") return "Cancelled.";
    if (error.kind === "superseded") return "Replaced by a newer download.";
    return error.message;
}

/** A `download` event from the server. */
export function applyDownloadUpdate(update: DownloadUpdate & { onlineTrack?: OnlineTrack }): void {
    const { recordingId, jobId } = update;
    let existing = useDownloads.getState().jobs[recordingId];

    if (update.state === "done") {
        if (existing) notify(`Downloaded “${existing.track.title}”`);
        setJob(recordingId, null);
        return;
    }
    if (update.state === "cancelled") {
        setJob(recordingId, null);
        return;
    }

    // Started elsewhere: show it too.
    if (!existing && update.onlineTrack) {
        existing = { ...idle, track: update.onlineTrack, jobId, state: "queued" };
    }
    if (!existing) return;

    const base = { ...idle, track: existing.track, jobId };
    switch (update.state) {
        case "failed":
            setJob(recordingId, { ...base, state: "failed", error: describe(update.error) });
            return;
        case "needsChoice":
            setJob(recordingId, { ...base, state: "needsChoice", candidates: update.candidates });
            return;
        case "downloading":
            setJob(recordingId, { ...base, state: "downloading", progress: update.progress });
            return;
        default:
            setJob(recordingId, { ...base, state: update.state });
    }
}

// ---------- Re-downloads (a song's audio replaced from a YouTube link) ----------

export const YOUTUBE_LINK = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com\/(watch\?|shorts\/)|youtu\.be\/)\S+$/i;

export async function redownload(track: Track, url: string): Promise<void> {
    if (useDownloads.getState().redownloads[track.id]) return;
    setRedownload(track.id, { trackId: track.id, title: track.title, phase: "preparing", progress: null });
    try {
        await (await serverClient()).redownload(track.id, url);
        notify(`Re-downloading “${track.title}”`);
    } catch (error) {
        setRedownload(track.id, null);
        notify(`Couldn't re-download: ${describeOnlineError(error)}`);
    }
}

export function cancelRedownload(trackId: string): void {
    void serverClient()
        .then(client => client.cancelRedownload(trackId))
        .catch(() => undefined)
        .finally(() => setRedownload(trackId, null));
}

interface RedownloadUpdate {
    trackId: string;
    state: string;
    progress?: number | null;
    error?: { kind: string; message?: string };
    title?: string;
}

/** A `redownload` event from the server. */
export function applyRedownloadUpdate(update: RedownloadUpdate): void {
    const existing = useDownloads.getState().redownloads[update.trackId];
    const title = existing?.title ?? update.title ?? "a song";
    const job = (phase: RedownloadJob["phase"], progress: number | null): RedownloadJob => ({
        trackId: update.trackId,
        title,
        phase,
        progress,
    });

    switch (update.state) {
        case "preparing":
            setRedownload(update.trackId, job("preparing", null));
            return;
        case "downloading":
            setRedownload(update.trackId, job("downloading", update.progress ?? null));
            return;
        case "tagging":
            setRedownload(update.trackId, job("replacing", 1));
            return;
        case "failed":
            setRedownload(update.trackId, null);
            notify(`Couldn't re-download “${title}”: ${update.error?.message ?? "it failed"}`);
            return;
        case "cancelled":
            setRedownload(update.trackId, null);
    }
}

/** A `redownloadDone` event: the song now has a new id. */
export function applyRedownloadDone(oldId: string): void {
    const job = useDownloads.getState().redownloads[oldId];
    if (job) notify(`Re-downloaded “${job.title}”`);
    setRedownload(oldId, null);
}

/** How many downloads are running or waiting for a choice, for the badge. */
export function useActiveDownloadCount(): number {
    return useDownloads(state => Object.keys(state.jobs).length + Object.keys(state.redownloads).length);
}
