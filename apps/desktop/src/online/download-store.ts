import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import type { DownloadState, DownloadUpdate, OnlineTrack, VideoCandidate } from "@music/shared-types";
import { useLibraryStore } from "../stores/library-store";
import { DOWNLOAD_EVENT, cancelDownload, describeOnlineError, startDownload } from "./online-api";

/** States a job can be in while the UI shows it (done/cancelled jobs are removed). */
export type ActiveDownloadState = Exclude<DownloadState["state"], "done" | "cancelled">;

export interface DownloadJob {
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
    /** Keyed by MusicBrainz recording id. */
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

        if (!musicFolder) {
            set(state => ({
                jobs: withJob(state.jobs, track.recordingId, {
                    ...idleFields,
                    jobId: null,
                    state: "failed",
                    error: "Choose a music folder first.",
                }),
            }));
            return;
        }

        // Show "Queued" right away; the backend's events take over from here.
        set(state => ({
            jobs: withJob(state.jobs, track.recordingId, { ...idleFields, jobId: null, state: "queued" }),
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
            // Nothing running in the backend; just clear the row.
            set(state => ({ jobs: withJob(state.jobs, recordingId, null) }));
            return;
        }

        void cancelDownload(job.jobId);
    },
}));

function applyUpdate(update: DownloadUpdate): void {
    const { recordingId, jobId } = update;

    switch (update.state) {
        case "done":
            useLibraryStore.getState().addTracks([update.track]);
            useDownloadStore.setState(state => ({ jobs: withJob(state.jobs, recordingId, null) }));
            return;

        case "cancelled":
            useDownloadStore.setState(state => ({ jobs: withJob(state.jobs, recordingId, null) }));
            return;

        case "failed":
            useDownloadStore.setState(state => ({
                jobs: withJob(state.jobs, recordingId, {
                    ...idleFields,
                    jobId,
                    state: "failed",
                    error: describeOnlineError(update.error),
                }),
            }));
            return;

        case "needsChoice":
            useDownloadStore.setState(state => ({
                jobs: withJob(state.jobs, recordingId, {
                    ...idleFields,
                    jobId,
                    state: "needsChoice",
                    candidates: update.candidates,
                }),
            }));
            return;

        default:
            useDownloadStore.setState(state => ({
                jobs: withJob(state.jobs, recordingId, {
                    ...idleFields,
                    jobId,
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
