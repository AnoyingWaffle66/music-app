import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import type { DownloadState, DownloadUpdate, OnlineTrack, Track, VideoCandidate } from "@music/shared-types";
import { isServerLibrary, serverTrackUri, useLibraryStore } from "../stores/library-store";
import { isConnected } from "../server/server-session";
import { DOWNLOAD_EVENT, cancelDownload, describeOnlineError, startDownload } from "./online-api";

/** States a job can be in while the UI shows it (done/cancelled jobs are removed). */
export type ActiveDownloadState = Exclude<DownloadState["state"], "done" | "cancelled">;

export interface DownloadJob {
    /** What's being downloaded, so the Downloads page can show and retry it. */
    track: OnlineTrack;
    /** null until the backend has assigned one. */
    jobId: string | null;
    state: ActiveDownloadState;
    /** 0–1 while downloading, when the size is known. */
    progress: number | null;
    error: string | null;
    /** Set in the "needsChoice" state. */
    candidates: VideoCandidate[];
}

/** States where the job is over and the row offers a fresh start. */
function isRestartable(job: DownloadJob): boolean {
    return job.state === "failed" || job.state === "needsChoice";
}

const idleFields = { progress: null, error: null, candidates: [] };

interface DownloadStore {
    /** Keyed by `OnlineTrack.recordingId`. */
    jobs: Record<string, DownloadJob>;
    /** `sourceUrl` skips matching and downloads that YouTube video. */
    start: (track: OnlineTrack, sourceUrl?: string) => Promise<void>;
    cancel: (recordingId: string) => void;
}

function withJob(
    jobs: Record<string, DownloadJob>,
    recordingId: string,
    job: DownloadJob | null
): Record<string, DownloadJob> {
    const next = { ...jobs };
    if (job) next[recordingId] = job;
    else delete next[recordingId];
    return next;
}

export const useDownloadStore = create<DownloadStore>((set, get) => ({
    jobs: {},

    start: async (track, sourceUrl) => {
        const musicFolder = useLibraryStore.getState().musicFolder;
        const existing = get().jobs[track.recordingId];

        if (existing && !isRestartable(existing)) return;

        // Connected to a server: into its library. Otherwise into the music
        // folder (which syncs when the connection has library copying enabled).
        const toServer = isServerLibrary() && isConnected();

        if (!toServer && !musicFolder) {
            set(state => ({
                jobs: withJob(state.jobs, track.recordingId, {
                    ...idleFields,
                    track,
                    jobId: null,
                    state: "failed",
                    error: isServerLibrary()
                        ? "The server can't be reached. Choose a music folder (Settings) to download while offline."
                        : "Choose a music folder first.",
                }),
            }));
            return;
        }

        // Show "Queued" right away; the backend's events take over from here.
        set(state => ({
            jobs: withJob(state.jobs, track.recordingId, { ...idleFields, track, jobId: null, state: "queued" }),
        }));

        try {
            const jobId = await startDownload(track, musicFolder, sourceUrl ?? null);

            set(state => {
                const job = state.jobs[track.recordingId];
                // The job may already have finished and been removed.
                return job ? { jobs: withJob(state.jobs, track.recordingId, { ...job, jobId }) } : {};
            });
        } catch (error) {
            set(state => ({
                jobs: withJob(state.jobs, track.recordingId, {
                    ...idleFields,
                    track,
                    jobId: null,
                    state: "failed",
                    error: describeOnlineError(error),
                }),
            }));
        }
    },

    cancel: recordingId => {
        const job = get().jobs[recordingId];

        if (!job) return;

        if (isRestartable(job) || !job.jobId) {
            // Nothing running in the backend: clear the row. A stopped job is
            // still dismissed there, so the server drops Spotify import songs
            // waiting for it instead of starting them again after a restart.
            set(state => ({ jobs: withJob(state.jobs, recordingId, null) }));
            if (job.jobId) void cancelDownload(job.jobId).catch(() => {});
            return;
        }

        void cancelDownload(job.jobId);
    },
}));

type DoneListener = (recordingId: string, track: Track) => void;

const doneListeners = new Set<DoneListener>();

/** Called with each finished download's library track. Returns the unsubscribe function. */
export function onDownloadDone(listener: DoneListener): () => void {
    doneListeners.add(listener);
    return () => doneListeners.delete(listener);
}

/**
 * A `download` event from the server: the same update as this app's own,
 * with a finished song listed by its path in the server's library.
 */
export function applyServerDownloadUpdate(update: DownloadUpdate & { onlineTrack?: OnlineTrack }): void {
    // Started elsewhere (another device, or the server's Spotify import):
    // show it too, from what the server says is being downloaded.
    const known = useDownloadStore.getState().jobs[update.recordingId];

    if (!known && update.onlineTrack && update.state !== "done" && update.state !== "cancelled") {
        const track = update.onlineTrack;
        useDownloadStore.setState(state => ({
            jobs: withJob(state.jobs, update.recordingId, {
                ...idleFields,
                track,
                jobId: update.jobId,
                state: "queued",
            }),
        }));
    }

    if (update.state === "done") {
        applyUpdate({ ...update, track: { ...update.track, uri: serverTrackUri(update.track.id, update.track.uri) } });
    } else {
        applyUpdate(update);
    }
}

function applyUpdate(update: DownloadUpdate): void {
    const { recordingId, jobId } = update;
    const existing = useDownloadStore.getState().jobs[recordingId];

    switch (update.state) {
        case "done":
            useLibraryStore.getState().addTracks([update.track]);
            // Before the job disappears, so watchers of `jobs` can tell a
            // finished download from a dismissed one.
            for (const listener of doneListeners) listener(recordingId, update.track);
            useDownloadStore.setState(state => ({ jobs: withJob(state.jobs, recordingId, null) }));
            return;

        case "cancelled":
            useDownloadStore.setState(state => ({ jobs: withJob(state.jobs, recordingId, null) }));
            return;
    }

    // Every job is created by `start`, which records the track first.
    if (!existing) return;

    const base = { ...idleFields, track: existing.track, jobId };

    switch (update.state) {
        case "failed":
            useDownloadStore.setState(state => ({
                jobs: withJob(state.jobs, recordingId, {
                    ...base,
                    state: "failed",
                    error: describeOnlineError(update.error),
                }),
            }));
            return;

        case "needsChoice":
            useDownloadStore.setState(state => ({
                jobs: withJob(state.jobs, recordingId, {
                    ...base,
                    state: "needsChoice",
                    candidates: update.candidates,
                }),
            }));
            return;

        default:
            useDownloadStore.setState(state => ({
                jobs: withJob(state.jobs, recordingId, {
                    ...base,
                    state: update.state,
                    progress: update.state === "downloading" ? update.progress : null,
                }),
            }));
    }
}

/** Subscribes to backend download events. Returns the unsubscribe function. */
export function listenForDownloads(): () => void {
    const unlisten = listen<DownloadUpdate>(DOWNLOAD_EVENT, event => applyUpdate(event.payload));

    return () => {
        void unlisten.then(stop => stop());
    };
}
