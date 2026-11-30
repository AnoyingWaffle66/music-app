import { useEffect, useState } from "react";
import type { Track } from "@music/shared-types";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { loadQueueSnapshot, loadSettings, type UserSettings } from "./settings";
import { resolveTracks, useLibraryStore } from "./stores/library-store";
import { loadCollections } from "./stores/collections-store";
import { ALL_SONGS_SOURCE } from "./playback-sources";


/**
 * Rebuilds the main queue. Uses the saved snapshot when there is one; settings
 * from before playlists existed have none, and back then the whole library was
 * the queue, so fall back to that.
 */
function restoreMainQueue(library: Track[], byId: Map<string, Track>) {
    const snapshot = loadQueueSnapshot();

    if (snapshot) {
        return {
            tracks: resolveTracks(snapshot.trackIds, byId),
            source: snapshot.source,
        };
    }

    return { tracks: library, source: ALL_SONGS_SOURCE };
}

/**
 * Finds the main-queue position to resume from. The saved index wins when it
 * still points at the saved track (it disambiguates duplicates); otherwise the
 * track is looked up by URI.
 */
function findMainIndex(tracks: Track[], settings: UserSettings): number {
    // Older settings have no mainTrackUri; fall back to the current track,
    // which was always a main-queue track then.
    const uri = settings.mainTrackUri ?? settings.currentTrackUri;

    if (!uri) return -1;

    const saved = settings.mainQueueIndex;

    if (saved !== null && tracks[saved]?.uri === uri) return saved;

    let index = tracks.findIndex(track => track.uri === uri);

    if (index < 0 && !settings.playingFromPriority && settings.currentTrackUri) {
        index = tracks.findIndex(track => track.uri === settings.currentTrackUri);
    }

    return index;
}

/**
 * Restores volume, the library, playlists, the queue and the playback position
 * from saved settings. Failures are logged and skipped so the app still starts.
 */
export async function restorePlayback(
    controller: PlaybackControllerDesktop
): Promise<void> {
    const settings = loadSettings();

    // Independent of the music folder, so start it right away.
    const collections = loadCollections();

    try {
        await controller.setVolume(settings.volume);
    } catch (error) {
        console.error(`Failed to restore volume: ${error}`);
    }

    if (settings.musicFolder) {
        try {
            const library = await useLibraryStore.getState().scan(settings.musicFolder);
            const byUri = new Map(library.map(track => [track.uri, track]));
            const { byId } = useLibraryStore.getState();
            const { tracks, source } = restoreMainQueue(library, byId);

            // Priority tracks no longer in the library are dropped.
            const priorityTracks = settings.priorityQueueUris.flatMap(
                uri => byUri.get(uri) ?? []
            );

            const priorityCurrent =
                settings.playingFromPriority && settings.currentTrackUri
                    ? byUri.get(settings.currentTrackUri) ?? null
                    : null;

            const mainIndex = findMainIndex(tracks, settings);
            const hasSavedPosition = mainIndex >= 0 || priorityCurrent;

            controller.queue.restore(
                tracks,
                Math.max(mainIndex, 0),
                tracks.length > 0 ? source : null,
                priorityTracks,
                priorityCurrent
            );

            if (hasSavedPosition) {
                await controller.loadCurrentTrack();

                // The saved position belongs to currentTrackUri; skip it if
                // that track vanished and we fell back.
                if (
                    controller.queue.getCurrentTrack()?.uri ===
                    settings.currentTrackUri
                ) {
                    await controller.seek(settings.positionSeconds);
                }
            }
        } catch (error) {
            console.error(`Failed to restore music folder: ${error}`);
        }
    }

    await collections;
}

/** Runs {@link restorePlayback} once on mount; returns true once it finishes. */
export function useRestorePlayback(
    controller: PlaybackControllerDesktop
): boolean {
    const [initialized, setInitialized] = useState(false);

    useEffect(() => {
        restorePlayback(controller).then(() => setInitialized(true));
    }, [controller]);

    return initialized;
}
