import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import type { ContextMenuItem } from "./components/context-menu/ContextMenu";
import { invalidateTrackArtwork } from "./components/cover-art/CoverArt";
import { describeOnlineError, YOUTUBE_LINK } from "./online/online-api";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { loadCollections } from "./stores/collections-store";
import { useLibraryStore } from "./stores/library-store";
import { confirmDialog, notify, promptDialog } from "./stores/ui-store";

/** Matches `REDOWNLOAD_EVENT` in src-tauri/src/online/redownload.rs. */
const REDOWNLOAD_EVENT = "redownload:update";

const IMAGE_LINK = /^https?:\/\/\S+$/i;

/**
 * Replacing a song's file has to go through the player when that song is
 * loaded, so it can let go of the file. Set once by the app.
 */
let controller: PlaybackControllerDesktop | null = null;

function replaceFile<T extends { track: Track }>(
    trackId: string,
    operation: () => Promise<T>
): Promise<T> {
    return controller ? controller.replaceTrackFile(trackId, operation) : operation();
}

/* ---------- Re-download progress ---------- */

export type RedownloadPhase = "preparing" | "downloading" | "replacing";

export interface RedownloadJob {
    trackId: string;
    title: string;
    phase: RedownloadPhase;
    /** 0–1 while downloading, when the size is known. */
    progress: number | null;
}

interface RedownloadState {
    jobs: Record<string, RedownloadJob>;
}

/** Re-downloads in progress, keyed by track id. */
export const useRedownloadStore = create<RedownloadState>(() => ({ jobs: {} }));

function updateJob(trackId: string, update: Partial<RedownloadJob>) {
    useRedownloadStore.setState(state => {
        const job = state.jobs[trackId];
        return job ? { jobs: { ...state.jobs, [trackId]: { ...job, ...update } } } : state;
    });
}

function removeJob(trackId: string) {
    useRedownloadStore.setState(state => {
        const { [trackId]: _removed, ...jobs } = state.jobs;
        return { jobs };
    });
}

export function isRedownloading(trackId: string): boolean {
    return trackId in useRedownloadStore.getState().jobs;
}

interface RedownloadUpdate {
    trackId: string;
    state: string;
    progress?: number | null;
}

/** Wires up the player and re-download progress. Returns a cleanup. */
export function setUpTrackEditing(playback: PlaybackControllerDesktop): () => void {
    controller = playback;

    const unlisten = listen<RedownloadUpdate>(REDOWNLOAD_EVENT, ({ payload }) => {
        if (payload.state === "downloading") {
            updateJob(payload.trackId, {
                phase: "downloading",
                progress: payload.progress ?? null,
            });
        } else if (payload.state === "preparing") {
            updateJob(payload.trackId, { phase: "preparing", progress: null });
        }
    });

    return () => {
        if (controller === playback) controller = null;
        void unlisten.then(stop => stop());
    };
}

/* ---------- Cover art ---------- */

type CoverSource = { kind: "file"; path: string } | { kind: "url"; url: string };

interface CoverResult {
    track: Track;
    artworkPath: string | null;
}

async function changeCover(track: Track, source: CoverSource): Promise<void> {
    if (isRedownloading(track.id)) {
        notify("Wait for the re-download to finish first");
        return;
    }

    try {
        const result = await replaceFile(track.id, () =>
            invoke<CoverResult>("set_track_cover", { path: track.uri, source })
        );

        useLibraryStore.getState().addTracks([result.track]);
        invalidateTrackArtwork(
            result.track.uri,
            result.artworkPath ? convertFileSrc(result.artworkPath) : null
        );
        notify("Cover updated");
    } catch (error) {
        console.error(`Failed to change cover: ${error}`);
        notify(`Couldn't change the cover: ${error}`);
    }
}

export async function changeCoverFromFile(track: Track): Promise<void> {
    const path = await open({
        multiple: false,
        directory: false,
        title: `Choose a cover for “${track.title}”`,
        filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png"] }],
    });

    if (!path || Array.isArray(path)) return;

    await changeCover(track, { kind: "file", path });
}

export async function changeCoverFromUrl(track: Track): Promise<void> {
    const url = await promptDialog({
        title: `Cover for “${track.title}”`,
        message: "Paste a link to a JPG or PNG image.",
        placeholder: "https://…",
        maxLength: 2048,
        isValid: value => IMAGE_LINK.test(value),
        confirmLabel: "Use image",
    });

    if (!url) return;

    await changeCover(track, { kind: "url", url });
}

/** "Change cover" entries, shared by every song menu. */
export function coverMenuItems(track: Track): ContextMenuItem[] {
    const busy = isRedownloading(track.id);

    return [
        {
            label: "Change cover from file…",
            onSelect: () => void changeCoverFromFile(track),
            disabled: busy,
        },
        {
            label: "Change cover from link…",
            onSelect: () => void changeCoverFromUrl(track),
            disabled: busy,
        },
    ];
}

/* ---------- Re-download ---------- */

interface RedownloadResult {
    track: Track;
    oldId: string;
}

function isM4a(track: Track): boolean {
    return /\.m4a$/i.test(track.uri);
}

export async function redownloadTrack(track: Track): Promise<void> {
    const musicFolder = useLibraryStore.getState().musicFolder;

    if (!musicFolder || isRedownloading(track.id)) return;

    const url = await promptDialog({
        title: `Re-download “${track.title}”`,
        message:
            "Paste a YouTube link. The audio is replaced; title, artist, album and cover are kept.",
        placeholder: "https://www.youtube.com/watch?v=…",
        maxLength: 2048,
        isValid: value => YOUTUBE_LINK.test(value),
        confirmLabel: "Re-download",
    });

    if (!url) return;

    if (!isM4a(track)) {
        const confirmed = await confirmDialog({
            title: "Save as .m4a?",
            message:
                "Downloads are saved as .m4a, so this song's file will change format and the old file will be removed. Playlists and liked songs are updated.",
            confirmLabel: "Re-download",
        });

        if (!confirmed) return;
    }

    // Checked again: the dialogs left time for another start.
    if (isRedownloading(track.id)) return;

    useRedownloadStore.setState(state => ({
        jobs: {
            ...state.jobs,
            [track.id]: { trackId: track.id, title: track.title, phase: "preparing", progress: null },
        },
    }));

    try {
        await invoke("redownload_prepare", { path: track.uri, url, musicFolder });
    } catch (error) {
        removeJob(track.id);

        const message = describeOnlineError(error);
        if (message !== "Cancelled.") notify(`Couldn't re-download “${track.title}”: ${message}`);
        else notify(`Re-download of “${track.title}” cancelled`);
        return;
    }

    updateJob(track.id, { phase: "replacing", progress: 1 });

    try {
        const result = await replaceFile(track.id, () =>
            invoke<RedownloadResult>("redownload_commit", { path: track.uri })
        );

        const library = useLibraryStore.getState();
        const moved = result.track.id !== result.oldId;

        if (moved) library.removeTracks([result.oldId]);
        library.addTracks([result.track]);

        // The tags (and so the cover) were copied, but a moved file has a new
        // uri; either way, look the artwork up again.
        invalidateTrackArtwork(result.track.uri);

        if (moved) {
            invalidateTrackArtwork(track.uri, null);
            await loadCollections();
        }

        notify(`Re-downloaded “${result.track.title}”`);
    } catch (error) {
        console.error(`Failed to replace song file: ${describeOnlineError(error)}`);
        notify(`Couldn't replace “${track.title}”: ${describeOnlineError(error)}`);
        void invoke("cancel_redownload", { path: track.uri }).catch(() => {});
    } finally {
        removeJob(track.id);
    }
}

export function cancelRedownload(track: Pick<Track, "uri">): void {
    void invoke("cancel_redownload", { path: track.uri }).catch(error =>
        console.error(`Failed to cancel re-download: ${error}`)
    );
}

/** The Songs page's re-download entry (or cancel, while one runs). */
export function redownloadMenuItem(track: Track): ContextMenuItem {
    const job = useRedownloadStore.getState().jobs[track.id];

    if (job) {
        return {
            label: "Cancel re-download",
            onSelect: () => cancelRedownload(track),
            disabled: job.phase === "replacing",
        };
    }

    return {
        label: "Re-download from YouTube…",
        onSelect: () => void redownloadTrack(track),
        disabled: !useLibraryStore.getState().musicFolder,
    };
}
