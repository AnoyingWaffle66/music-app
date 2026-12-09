import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { PlaybackControllerDesktop, PlaybackSnapshot } from "./playback-controller";
import { useAudioEffectsStore } from "./stores/audio-effects-store";
import { useLibraryStore } from "./stores/library-store";
import { usePlaybackSelector } from "./use-playback";
import { upcomingTracks } from "./use-server-prefetch";

/** Upcoming songs measured ahead of time. */
const ANALYZE_COUNT = 2;

/** Waits for the queue to settle (e.g. skipping through songs). */
const ANALYZE_DELAY_MS = 1500;

const selectQueueVersion = (snapshot: PlaybackSnapshot) => ({ queueVersion: snapshot.queueVersion });

/**
 * With volume normalization on (Settings > Equalizer), measures how loud the
 * next few songs are before they play, so they start at the right level.
 * Songs not on this device yet are measured when they play.
 */
export function useLoudnessPrefetch(controller: PlaybackControllerDesktop): void {
    const { queueVersion } = usePlaybackSelector(controller, selectQueueVersion);
    const normalize = useAudioEffectsStore(state => state.audioEffects.normalize);

    useEffect(() => {
        if (!normalize) return;

        const timer = setTimeout(() => {
            const uris = upcomingTracks(controller).slice(0, ANALYZE_COUNT).map(track => track.uri);
            if (uris.length > 0) void invoke("analyze_loudness", { uris }).catch(() => {});
        }, ANALYZE_DELAY_MS);

        return () => clearTimeout(timer);
    }, [controller, queueVersion, normalize]);
}

/** Waits for the library to settle (a scan adds songs in batches). */
const LIBRARY_DELAY_MS = 3000;

/**
 * With volume normalization on, measures every song of the library in the
 * background (songs measured before are skipped), so songs start right away
 * instead of waiting to be measured first. Sent again when the library changes.
 */
export function useLoudnessLibrary(): void {
    const tracks = useLibraryStore(state => state.tracks);
    const normalize = useAudioEffectsStore(state => state.audioEffects.normalize);

    useEffect(() => {
        if (!normalize || tracks.length === 0) return;

        const timer = setTimeout(() => {
            const uris = tracks.map(track => track.uri);
            void invoke("analyze_library", { uris }).catch(error =>
                console.error(`Failed to start measuring the library: ${error}`),
            );
        }, LIBRARY_DELAY_MS);

        return () => clearTimeout(timer);
    }, [tracks, normalize]);
}
