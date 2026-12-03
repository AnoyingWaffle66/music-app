import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { create } from "zustand";
import type { OnlineTrack } from "@music/shared-types";
import { player } from "../playback/controller";
import { serverClient } from "../server/session";
import { notify } from "../ui/toast-store";

/**
 * 30-second previews of online results, streamed straight from Deezer.
 * The library player pauses while one plays; it doesn't resume by itself.
 */

interface PreviewState {
    /** The result being previewed (loading or playing). */
    recordingId: string | null;
    loading: boolean;
}

export const usePreview = create<PreviewState>(() => ({ recordingId: null, loading: false }));

let audio: AudioPlayer | null = null;
let token = 0;
let loadTimer: ReturnType<typeof setTimeout> | null = null;
/** Gives up on a preview that hasn't started by then (no internet on the phone, say). */
const LOAD_TIMEOUT_MS = 10_000;

function failed(): void {
    stopPreview();
    notify("Couldn't play the preview. Previews stream from the internet, not from your server.");
}

async function previewUrl(track: OnlineTrack): Promise<string | null> {
    // Signed links expire: ask the server for a fresh one, falling back to the result's.
    try {
        return (await (await serverClient()).onlinePreviewUrl(track.recordingId)) ?? track.previewUrl;
    } catch {
        return track.previewUrl;
    }
}

export async function togglePreview(track: OnlineTrack): Promise<void> {
    if (usePreview.getState().recordingId === track.recordingId) {
        stopPreview();
        return;
    }
    stopPreview();
    const mine = ++token;
    usePreview.setState({ recordingId: track.recordingId, loading: true });

    const url = await previewUrl(track);
    if (mine !== token) return;
    if (!url) {
        usePreview.setState({ recordingId: null, loading: false });
        notify("No preview for this song.");
        return;
    }

    if (player.getSnapshot().playing) player.pause();
    audio = createAudioPlayer(url);
    const playing = audio;
    playing.addListener("playbackStatusUpdate", status => {
        if (playing !== audio) return;
        if (status.error) {
            failed();
            return;
        }
        if (status.playing && usePreview.getState().loading) {
            if (loadTimer) clearTimeout(loadTimer);
            loadTimer = null;
            usePreview.setState({ loading: false });
        }
        if (status.didJustFinish) stopPreview();
    });
    loadTimer = setTimeout(() => {
        loadTimer = null;
        if (playing === audio && usePreview.getState().loading) failed();
    }, LOAD_TIMEOUT_MS);
    playing.play();
}

export function stopPreview(): void {
    token++;
    if (loadTimer) clearTimeout(loadTimer);
    loadTimer = null;
    if (audio) {
        const old = audio;
        audio = null;
        old.pause();
        old.remove();
        // On Android remove() only forgets the player: release() frees the native player and its
        // audio output. Left to the garbage collector, a few dozen previews use up the app's audio
        // outputs and nothing new can play.
        old.release();
    }
    if (usePreview.getState().recordingId !== null) usePreview.setState({ recordingId: null, loading: false });
}

// The library player starting again ends the preview.
player.subscribe(() => {
    if (audio && player.getSnapshot().playing) stopPreview();
});
