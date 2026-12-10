import { useEffect, useRef } from "react";
import type { Track } from "@music/shared-types";
import type {
    PlaybackControllerDesktop,
    PlaybackSnapshot,
} from "./playback-controller";
import { usePlaybackSelector } from "./use-playback";
import { mergeSettings, saveQueueSnapshot } from "./settings";

// How often the playback position is written to storage while playing.
// Pause, seek, track changes and closing the window also save it immediately.
const POSITION_SAVE_INTERVAL_MS = 5000;

const selectQueueVersion = (snapshot: PlaybackSnapshot) => ({
    queueVersion: snapshot.queueVersion,
});

/**
 * Saves playback state to settings: the position periodically and on window
 * close, the queue position whenever the queue changes, and the main
 * queue's contents whenever a new source starts playing. Does nothing until
 * `enabled` is true, so restoring doesn't overwrite the saved state.
 */
export function usePersistPlayback(
    controller: PlaybackControllerDesktop,
    enabled: boolean
): void {
    const { queueVersion } = usePlaybackSelector(controller, selectQueueVersion);
    const savedMainTracks = useRef<Track[] | null>(null);

    // Persist the playback position periodically while playing, rather than
    // on every 100 ms tick, plus once more when the window closes.
    useEffect(() => {
        if (!enabled) return;

        let lastSaved = 0;

        const persistPosition = () => {
            const track = controller.queue.getCurrentTrack();

            if (!track) return;

            mergeSettings({
                currentTrackUri: track.uri,
                positionSeconds: controller.getSnapshot().position,
            });
        };

        const unsubscribe = controller.subscribe(() => {
            const now = Date.now();

            if (now - lastSaved < POSITION_SAVE_INTERVAL_MS) return;

            lastSaved = now;
            persistPosition();
        });

        window.addEventListener("beforeunload", persistPosition);

        return () => {
            unsubscribe();
            window.removeEventListener("beforeunload", persistPosition);
        };
    }, [controller, enabled]);

    // Persist the priority queue and main-queue position whenever the queue
    // changes (add / remove / track advance / new source played).
    useEffect(() => {
        if (!enabled) return;

        const queue = controller.queue;

        mergeSettings({
            // Track changes land here too, so the current track is saved
            // without waiting for the next periodic position save.
            currentTrackUri: queue.getCurrentTrack()?.uri ?? null,
            positionSeconds: controller.getSnapshot().position,
            priorityQueueUris: queue
                .getPriorityEntries()
                .map(entry => entry.track.uri),
            mainTrackUri: queue.getMainTrack()?.uri ?? null,
            mainQueueIndex:
                queue.getCurrentIndex() >= 0 ? queue.getCurrentIndex() : null,
            playingFromPriority: queue.isPlayingFromPriority(),
        });

        // The main queue only gets a new array when a new source is played or
        // shuffle is toggled, so this (potentially large) write is skipped on
        // track changes.
        const tracks = queue.getTracks();

        if (tracks !== savedMainTracks.current) {
            savedMainTracks.current = tracks;
            saveQueueSnapshot({
                source: queue.getSource(),
                trackIds: queue.getOriginalTracks().map(track => track.id),
                shuffleOrder: queue.getShuffleOrder(),
                shuffleRecipe: queue.getShuffleRecipe(),
            });
        }
    }, [controller, queueVersion, enabled]);
}
