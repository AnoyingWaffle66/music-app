import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "@music/shared-types";
import type { PlaybackControllerDesktop, PlaybackSnapshot } from "./playback-controller";
import { isServerTrack } from "./stores/library-store";
import { usePlaybackSelector } from "./use-playback";

/** Upcoming server songs downloaded ahead of time. */
const PREFETCH_COUNT = 2;

/** Waits for the queue to settle (e.g. skipping through songs). */
const PREFETCH_DELAY_MS = 1500;

const selectQueueVersion = (snapshot: PlaybackSnapshot) => ({ queueVersion: snapshot.queueVersion });

/** The songs that play next, in order: "Add to queue" songs first. */
export function upcomingTracks(controller: PlaybackControllerDesktop): Track[] {
    const queue = controller.queue;
    return [
        ...queue.getPriorityEntries().map(entry => entry.track),
        ...queue.getTracks().slice(queue.getCurrentIndex() + 1),
    ];
}

/**
 * Downloads the next few server songs in the queue ahead of time, so they
 * start instantly and also play offline. How many is a setting
 * (Settings > Server > Offline cache).
 */
export function useServerPrefetch(controller: PlaybackControllerDesktop): void {
    const { queueVersion } = usePlaybackSelector(controller, selectQueueVersion);

    useEffect(() => {
        const timer = setTimeout(() => {
            const count = PREFETCH_COUNT;

            const uris = upcomingTracks(controller)
                .filter(isServerTrack)
                .slice(0, count)
                .map(track => track.uri);

            if (uris.length > 0) void invoke("server_prefetch", { uris }).catch(() => {});
        }, PREFETCH_DELAY_MS);

        return () => clearTimeout(timer);
    }, [controller, queueVersion]);
}
