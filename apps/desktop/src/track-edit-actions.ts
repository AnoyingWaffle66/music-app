import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import type { ContextMenuItem } from "./components/context-menu/ContextMenu";
import { invalidateTrackArtwork } from "./components/cover-art/CoverArt";
import { describeOnlineError, YOUTUBE_LINK } from "./online/online-api";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { replaceTrackId } from "./stores/collections-store";
import { useDeletedSongsStore } from "./stores/deleted-songs-store";
import { isServerTrack, serverTrackUri, useLibraryStore } from "./stores/library-store";
import { describeServerError, serverClient } from "./server/server-session";
import { fromServerDeletedSong } from "./stores/deleted-songs-store";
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

function removeFile<T>(trackId: string, operation: () => Promise<T>): Promise<T> {
    return controller ? controller.removeTrackFile(trackId, operation) : operation();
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
    error?: { kind: string; message?: string };
}

/** Re-download progress, from this app or (server songs) the server. */
export function applyRedownloadUpdate(payload: RedownloadUpdate): void {
    if (payload.state === "downloading") {
        updateJob(payload.trackId, {
            phase: "downloading",
            progress: payload.progress ?? null,
        });
    } else if (payload.state === "preparing") {
        updateJob(payload.trackId, { phase: "preparing", progress: null });
    } else if (payload.state === "tagging") {
        updateJob(payload.trackId, { phase: "replacing", progress: 1 });
    } else if (payload.state === "failed" || payload.state === "cancelled") {
        serverRedownloads.get(payload.trackId)?.reject(payload);
    }
}

/** Server re-downloads waiting for their result, by old track id. */
const serverRedownloads = new Map<
    string,
    { resolve: (track: Track) => void; reject: (update: RedownloadUpdate) => void }
>();

/**
 * A song's audio was replaced on the server (by this device or another):
 * swap it in everywhere, keeping the player's place if it's playing.
 */
export async function applyServerRedownloadDone(oldId: string, listed: Track): Promise<void> {
    const track = { ...listed, uri: serverTrackUri(listed.id, listed.uri) };
    const waiting = serverRedownloads.get(oldId);

    if (waiting) {
        waiting.resolve(track);
        return;
    }

    // Another device's re-download.
    await replaceFile(oldId, async () => ({ track }));
    const library = useLibraryStore.getState();
    library.removeTracks([oldId]);
    library.addTracks([track]);
}

/** A server song's cover changed (on another device). */
export async function applyServerCoverChange(trackId: string): Promise<void> {
    await invoke("server_artwork_forget", { trackId });

    const track = useLibraryStore.getState().byId.get(trackId);
    if (track) invalidateTrackArtwork(track.uri);
}

/** Wires up the player and re-download progress. Returns a cleanup. */
export function setUpTrackEditing(playback: PlaybackControllerDesktop): () => void {
    controller = playback;

    const unlisten = listen<RedownloadUpdate>(REDOWNLOAD_EVENT, ({ payload }) => applyRedownloadUpdate(payload));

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

interface ServerCoverResult {
    track: Track;
    artworkPath: string | null;
}

async function changeServerCover(track: Track, source: CoverSource): Promise<void> {
    try {
        const result = await invoke<ServerCoverResult>("server_set_cover", { trackId: track.id, source });
        const updated = { ...result.track, uri: serverTrackUri(result.track.id, result.track.uri) };

        useLibraryStore.getState().addTracks([updated]);
        invalidateTrackArtwork(updated.uri, result.artworkPath ? convertFileSrc(result.artworkPath) : null);
        notify("Cover updated");
    } catch (error) {
        notify(`Couldn't change the cover: ${error}`);
    }
}

async function changeCover(track: Track, source: CoverSource): Promise<void> {
    if (isRedownloading(track.id)) {
        notify("Wait for the re-download to finish first");
        return;
    }

    if (isServerTrack(track)) return changeServerCover(track, source);

    try {
        // A cover lives in the tags, outside the audio the id comes from, so
        // the song keeps its id. Kept explicitly: a copy of another song has
        // an id the scan derived from its path, which a re-read doesn't know.
        const result = await replaceFile(track.id, () =>
            invoke<CoverResult>("set_track_cover", { path: track.uri, source }).then(result => ({
                ...result,
                track: { ...result.track, id: track.id },
            }))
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
    // Server songs need the server.
    const busy = isRedownloading(track.id) || (isServerTrack(track) && useLibraryStore.getState().offline);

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
    const onServer = isServerTrack(track);

    if ((!musicFolder && !onServer) || isRedownloading(track.id)) return;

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

    if (onServer) return redownloadOnServer(track, url);

    try {
        await invoke("redownload_prepare", { trackId: track.id, path: track.uri, url, musicFolder });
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
            invoke<RedownloadResult>("redownload_commit", { trackId: track.id, path: track.uri })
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
            // The backend already updated the file on disk; this updates the
            // in-memory copy too, so a later write doesn't undo it.
            await replaceTrackId(result.oldId, result.track.id);
        }

        notify(`Re-downloaded “${result.track.title}”`);
    } catch (error) {
        console.error(`Failed to replace song file: ${describeOnlineError(error)}`);
        notify(`Couldn't replace “${track.title}”: ${describeOnlineError(error)}`);
        void invoke("cancel_redownload", { trackId: track.id }).catch(() => {});
    } finally {
        removeJob(track.id);
    }
}

/**
 * Runs a re-download on the server and waits for its result (by event),
 * then swaps the new audio in. Playback continues meanwhile.
 */
async function redownloadOnServer(track: Track, url: string): Promise<void> {
    const result = new Promise<Track>((resolve, reject) => serverRedownloads.set(track.id, { resolve, reject }));

    try {
        await (await serverClient()).redownload(track.id, url);
        const replaced = await result;

        updateJob(track.id, { phase: "replacing", progress: 1 });
        await replaceFile(track.id, async () => ({ track: replaced }));

        const library = useLibraryStore.getState();
        library.removeTracks([track.id]);
        library.addTracks([replaced]);
        // The server moved playlists and likes; it says so with a
        // `collections` event, which reloads them.
        notify(`Re-downloaded “${replaced.title}”`);
    } catch (error) {
        const update = error as RedownloadUpdate;
        const message =
            update?.state === "cancelled"
                ? null
                : update?.error?.message ?? describeServerError(error);

        notify(message ? `Couldn't re-download “${track.title}”: ${message}` : `Re-download of “${track.title}” cancelled`);
    } finally {
        serverRedownloads.delete(track.id);
        removeJob(track.id);
    }
}

export function cancelRedownload(track: Pick<Track, "id" | "uri">): void {
    if (isServerTrack(track)) {
        void serverClient()
            .then(client => client.cancelRedownload(track.id))
            .catch(error => console.error(`Failed to cancel re-download: ${error}`));
        return;
    }

    void invoke("cancel_redownload", { trackId: track.id }).catch(error =>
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
        disabled: isServerTrack(track)
            ? useLibraryStore.getState().offline
            : !useLibraryStore.getState().musicFolder,
    };
}

/* ---------- Deleting ---------- */

/** Matches TRASH_RETENTION_DAYS in apps/server/src/settings.rs. */
const SERVER_TRASH_DAYS = 30;

/** Matches `DeleteError` in src-tauri/src/commands/track_delete.rs. */
interface DeleteError {
    kind: "trash" | "other";
    message: string;
}

function describeDeleteError(error: unknown): string {
    if (typeof error === "object" && error !== null && "message" in error) {
        return String((error as DeleteError).message);
    }
    return String(error);
}

function isTrashError(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as DeleteError).kind === "trash";
}

// Songs being deleted, so a second click can't start another delete.
const deleting = new Set<string>();

/**
 * Asks, then moves the song's file to the Recycle Bin and takes it out of the
 * library and the queue. Playlists and Liked keep it (under "Deleted songs")
 * so it can be downloaded again into the same place.
 */
export async function deleteTrack(track: Track): Promise<void> {
    if (isServerTrack(track)) return deleteServerTrack(track);

    const musicFolder = useLibraryStore.getState().musicFolder;

    if (!musicFolder || deleting.has(track.id)) return;

    if (isRedownloading(track.id)) {
        notify("Wait for the re-download to finish first");
        return;
    }

    const confirmed = await confirmDialog({
        title: `Delete “${track.title}”?`,
        message:
            "The file is moved to the Recycle Bin and the song is removed from the queue. Playlists and Liked list it under “Deleted songs”, so you can download it again.",
        confirmLabel: "Delete",
        destructive: true,
    });

    // Checked again: the dialog left time for a re-download or another delete.
    if (!confirmed || deleting.has(track.id) || isRedownloading(track.id)) return;

    deleting.add(track.id);

    const run = (permanent: boolean) =>
        removeFile(track.id, () =>
            invoke("delete_track", { path: track.uri, musicFolder, permanent })
        );

    try {
        try {
            await run(false);
        } catch (error) {
            if (!isTrashError(error)) throw error;

            const permanent = await confirmDialog({
                title: "Delete permanently?",
                message: `${describeDeleteError(error)} Delete “${track.title}” permanently instead? This can't be undone.`,
                confirmLabel: "Delete permanently",
                destructive: true,
            });

            if (!permanent) return;

            await run(true);
        }

        useDeletedSongsStore.getState().add(track);
        useLibraryStore.getState().removeTracks([track.id]);
        invalidateTrackArtwork(track.uri, null);
        notify(`Deleted “${track.title}”`);
    } catch (error) {
        console.error(`Failed to delete song: ${describeDeleteError(error)}`);
        notify(`Couldn't delete “${track.title}”: ${describeDeleteError(error)}`);
    } finally {
        deleting.delete(track.id);
    }
}

/**
 * Asks, then moves a server song to the server's trash and takes it out of
 * the library and the queue, on every device. Playlists and Liked keep it
 * under "Deleted songs", where it can be restored while it's in the trash.
 */
async function deleteServerTrack(track: Track): Promise<void> {
    if (deleting.has(track.id)) return;

    const confirmed = await confirmDialog({
        title: `Delete “${track.title}” from the server?`,
        message: `It's removed for every device and moved to the server's trash, where it's kept for ${SERVER_TRASH_DAYS} days. Playlists and Liked list it under “Deleted songs”, where you can restore it.`,
        confirmLabel: "Delete",
        destructive: true,
    });

    if (!confirmed || deleting.has(track.id)) return;

    deleting.add(track.id);

    try {
        const song = await removeFile(track.id, async () => (await serverClient()).deleteTrack(track.id));

        useDeletedSongsStore.getState().addFromServer(fromServerDeletedSong(song));
        useLibraryStore.getState().removeTracks([track.id]);
        notify(`Deleted “${track.title}”`);
    } catch (error) {
        notify(`Couldn't delete “${track.title}”: ${describeServerError(error)}`);
    } finally {
        deleting.delete(track.id);
    }
}

/**
 * Moves songs deleted on another device (peer sync) to the Recycle Bin, with
 * no questions: that device already asked. Never deletes permanently: a song
 * the Recycle Bin won't take stays, and is just left out of the library.
 * Returns the ids taken out of the library.
 */
export async function trashDeletedElsewhere(tracks: Track[]): Promise<string[]> {
    const musicFolder = useLibraryStore.getState().musicFolder;
    if (!musicFolder) return [];

    const removed: string[] = [];

    for (const track of tracks) {
        if (deleting.has(track.id) || isRedownloading(track.id)) continue;
        deleting.add(track.id);

        try {
            await removeFile(track.id, () => invoke("delete_track", { path: track.uri, musicFolder, permanent: false }));
            invalidateTrackArtwork(track.uri, null);
        } catch (error) {
            console.warn(`Couldn't move “${track.title}” to the Recycle Bin: ${describeDeleteError(error)}`);
        } finally {
            deleting.delete(track.id);
        }
        removed.push(track.id);
    }

    if (removed.length > 0) useLibraryStore.getState().removeTracks(removed);
    return removed;
}

/** "Delete from library…", for songs in the library. */
export function deleteMenuItem(track: Track): ContextMenuItem {
    return {
        label: "Delete from library…",
        onSelect: () => void deleteTrack(track),
        disabled: isServerTrack(track)
            ? useLibraryStore.getState().offline
            : !useLibraryStore.getState().musicFolder || isRedownloading(track.id),
    };
}
