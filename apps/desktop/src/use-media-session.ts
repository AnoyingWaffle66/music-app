import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Track } from "@music/shared-types";
import { PlaybackState } from "./enums/PlaybackState";
import type { PlaybackControllerDesktop } from "./playback-controller";
import type { AllPlayerActions } from "./use-player-actions";
import { artworkVersion, loadAlbumArtworkPath, subscribeToArtworkVersions } from "./components/cover-art/CoverArt";
import { useLibraryStore } from "./stores/library-store";

/** Sent by the backend when an OS media key or overlay button is pressed. */
type MediaControlEvent =
    | { action: "play" | "pause" | "toggle" | "next" | "previous" | "stop" }
    | { action: "seek"; position: number };

/** A position change bigger than this (beyond elapsed time) is a seek. */
const SEEK_THRESHOLD_SECONDS = 1.5;

function playbackStateName(state: PlaybackState): "playing" | "paused" | "stopped" {
    switch (state) {
        case PlaybackState.PLAYING:
            return "playing";
        case PlaybackState.PAUSED:
            return "paused";
        default:
            return "stopped";
    }
}

async function pushMetadata(track: Track, albumArt: string | undefined, duration: number, isCurrent: () => boolean) {
    // Artwork comes from the same on-disk cache the cover art components use.
    const embedded = await invoke<string | null>("get_track_artwork", { path: track.uri }).catch(() => null);
    const coverPath = embedded ?? (albumArt ? await loadAlbumArtworkPath(albumArt) : null);

    if (!isCurrent()) return;

    await invoke("media_set_metadata", {
        title: track.title,
        artist: track.artist ?? null,
        album: track.album ?? null,
        coverPath,
        durationSecs: duration > 0 ? duration : null,
    });
}

/**
 * Connects the player to the OS media session (Windows SMTC, macOS Now
 * Playing, Linux MPRIS): hardware media keys control playback even while the
 * app is in the background, and the OS overlay shows the current track.
 */
export function useMediaSession(
    controller: PlaybackControllerDesktop,
    actions: AllPlayerActions
): void {
    // OS -> app
    useEffect(() => {
        const unlisten = listen<MediaControlEvent>("media-control", ({ payload }) => {
            const playing = controller.getSnapshot().state === PlaybackState.PLAYING;

            switch (payload.action) {
                case "toggle":
                    actions.player.togglePlayback();
                    break;
                case "play":
                    if (!playing) actions.player.togglePlayback();
                    break;
                case "pause":
                case "stop":
                    if (playing) actions.player.togglePlayback();
                    break;
                case "next":
                    actions.player.next();
                    break;
                case "previous":
                    actions.player.previous();
                    break;
                case "seek":
                    void controller.seek(payload.position);
                    break;
            }
        });

        return () => void unlisten.then(stop => stop());
    }, [controller, actions]);

    // App -> OS. Pushed on track/state changes and seeks, not every progress tick.
    useEffect(() => {
        let metadataKey: string | null = null;
        let sentState: PlaybackState | null = null;
        let sentPosition = 0;
        let sentAt = 0;

        const sync = () => {
            const { state, position, duration } = controller.getSnapshot();
            const track = controller.queue.getCurrentTrack() ?? null;

            // Duration can arrive after the track loads, and the cover can be
            // changed while it plays, so both are part of the key.
            const albumArt = track ? useLibraryStore.getState().byId.get(track.id)?.albumArt : undefined;
            const key = track
                ? `${track.uri}\n${Math.round(duration)}\n${artworkVersion(track.uri)}\n${albumArt ?? ""}`
                : null;

            if (key !== metadataKey) {
                metadataKey = key;

                if (track) {
                    void pushMetadata(track, albumArt, duration, () => metadataKey === key).catch(error =>
                        console.error(`Failed to update media metadata: ${error}`)
                    );
                }
            }

            const now = performance.now();
            const elapsed = sentState === PlaybackState.PLAYING ? (now - sentAt) / 1000 : 0;
            const seeked = Math.abs(position - (sentPosition + elapsed)) > SEEK_THRESHOLD_SECONDS;

            if (state === sentState && !seeked) return;

            sentState = state;
            sentPosition = position;
            sentAt = now;

            void invoke("media_set_playback", {
                state: track ? playbackStateName(state) : "stopped",
                positionSecs: position,
            }).catch(error => console.error(`Failed to update media playback: ${error}`));
        };

        sync();
        const unsubscribeController = controller.subscribe(sync);
        const unsubscribeArtwork = subscribeToArtworkVersions(sync);
        const unsubscribeLibrary = useLibraryStore.subscribe(sync);

        return () => {
            unsubscribeController();
            unsubscribeArtwork();
            unsubscribeLibrary();
        };
    }, [controller]);
}
