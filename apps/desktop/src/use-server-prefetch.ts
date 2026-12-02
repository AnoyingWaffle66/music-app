import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { PlaybackControllerDesktop, PlaybackSnapshot } from "./playback-controller";
import { loadSettings } from "./settings";
import { isServerTrack } from "./stores/library-store";
import { usePlaybackSelector } from "./use-playback";

/** Waits for the queue to settle (e.g. skipping through songs). */
const PREFETCH_DELAY_MS = 1500;

const selectQueueVersion = (snapshot: PlaybackSnapshot) => ({ queueVersion: snapshot.queueVersion });

/**
 * Downloads the next few server songs in the queue ahead of time, so they
 * start instantly and also play offline. How many is a setting
 * (Settings > Server > Offline cache).
 */
export function useServerPrefetch(controller: PlaybackControllerDesktop): void {
    const { queueVersion } = usePlaybackSelector(controller, selectQueueVersion);

    useEffect(() => {
        const timer = setTimeout(() => {
            const count = loadSettings().prefetchCount;
            if (count === 0) return;

            const queue = controller.queue;
            const upcoming = [
                ...queue.getPriorityEntries().map(entry => entry.track),
                ...queue.getTracks().slice(queue.getCurrentIndex() + 1),
            ];
            const uris = upcoming
                .filter(isServerTrack)
                .slice(0, count)
                .map(track => track.uri);

            if (uris.length > 0) void invoke("server_prefetch", { uris }).catch(() => {});
        }, PREFETCH_DELAY_MS);

        return () => clearTimeout(timer);
    }, [controller, queueVersion]);
}
