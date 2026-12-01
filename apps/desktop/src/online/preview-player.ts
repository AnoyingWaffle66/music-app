import { create } from "zustand";
import type { OnlineTrack } from "@music/shared-types";
import { PlaybackState } from "../enums/PlaybackState";
import type { PlaybackControllerDesktop } from "../playback-controller";
import { onlinePreviewUrl } from "./online-api";

/**
 * Plays the 30-second previews of online search results, one at a time,
 * through the webview (they're MP3 streams, not library files).
 *
 * Starting a preview pauses the main player; it resumes when the preview
 * ends or is stopped. Starting the main player stops the preview.
 */

interface PreviewState {
    /** The recording id of the result being previewed. */
    playingId: string | null;
    /** True until the audio actually starts. */
    loading: boolean;
    /** 0–1. */
    progress: number;
}

export const usePreviewStore = create<PreviewState>(() => ({
    playingId: null,
    loading: false,
    progress: 0,
}));

let audio: HTMLAudioElement | null = null;
let controller: PlaybackControllerDesktop | null = null;
/** Whether the main player was playing when the preview paused it. */
let resumeMain = false;
let unsubscribeMain: (() => void) | null = null;
/** Bumped on every start/stop so a superseded start gives up. */
let generation = 0;

function element(): HTMLAudioElement {
    if (!audio) {
        audio = new Audio();
        audio.preload = "auto";

        audio.addEventListener("timeupdate", () => {
            if (!audio || usePreviewStore.getState().playingId === null) return;
            const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 30;
            usePreviewStore.setState({ progress: Math.min(1, audio.currentTime / duration) });
        });

        audio.addEventListener("ended", () => stopPreview());
    }

    return audio;
}

async function startAudio(el: HTMLAudioElement, url: string): Promise<void> {
    el.src = url;
    await el.play();
}

export function togglePreview(track: OnlineTrack, playback: PlaybackControllerDesktop): void {
    if (usePreviewStore.getState().playingId === track.recordingId) stopPreview();
    else void playPreview(track, playback);
}

export async function playPreview(track: OnlineTrack, playback: PlaybackControllerDesktop): Promise<void> {
    if (!track.previewUrl) return;

    const mine = ++generation;
    const el = element();
    el.pause();

    usePreviewStore.setState({ playingId: track.recordingId, loading: true, progress: 0 });

    // Switching previews keeps the original "resume afterwards" decision.
    if (!unsubscribeMain) {
        controller = playback;
        const snapshot = playback.getSnapshot();
        resumeMain = snapshot.state === PlaybackState.PLAYING;

        if (resumeMain) await playback.pause();

        unsubscribeMain = playback.subscribe(() => {
            const snapshot = playback.getSnapshot();
            if (audio) audio.volume = clampVolume(snapshot.volume);

            // The user started the main player: it wins.
            if (snapshot.state === PlaybackState.PLAYING) stopPreview(false);
        });
    }

    if (mine !== generation) return;
    el.volume = clampVolume(playback.getSnapshot().volume);

    try {
        await startAudio(el, track.previewUrl);
    } catch {
        if (mine !== generation) return;

        // Search results are cached for a while and preview URLs expire.
        try {
            const fresh = await onlinePreviewUrl(track.recordingId);
            if (mine !== generation) return;
            if (!fresh) throw new Error("No preview");
            await startAudio(el, fresh);
        } catch (error) {
            if (mine !== generation) return;
            console.error("Preview failed:", error);
            stopPreview();
            return;
        }
    }

    if (mine === generation) usePreviewStore.setState({ loading: false });
}

/** Stops the preview and, unless `resume` is false, resumes the main player if the preview paused it. */
export function stopPreview(resume = true): void {
    generation++;

    if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
    }

    unsubscribeMain?.();
    unsubscribeMain = null;

    if (usePreviewStore.getState().playingId !== null) {
        usePreviewStore.setState({ playingId: null, loading: false, progress: 0 });
    }

    if (resume && resumeMain && controller) void controller.resume();
    resumeMain = false;
    controller = null;
}

function clampVolume(volume: number): number {
    return Math.min(1, Math.max(0, volume));
}
