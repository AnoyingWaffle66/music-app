import { useEffect, useState } from "react";
import type { PlaybackSource, ShuffleRecipe, Track } from "@music/shared-types";
import { dropFromRecipe } from "@music/queue";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { loadQueueSnapshot, loadSettings, type UserSettings } from "./settings";
import { resolveTracks, useLibraryStore } from "./stores/library-store";
import { loadCollections } from "./stores/collections-store";
import { applyAudioEffects } from "./stores/audio-effects-store";
import { ALL_SONGS_SOURCE } from "./playback-sources";
import { applyCacheLimit, applySongQuality, connectServer, syncActiveServer } from "./server/server-session";

/** How long startup waits for the server before showing the saved library. */
const STARTUP_CONNECT_WAIT_MS = 4000;


/**
 * Rebuilds the main queue in its original order, plus the saved shuffle order
 * when there is one. Uses the saved snapshot when there is one; settings from
 * before playlists existed have none, and back then the whole library was the
 * queue, so fall back to that.
 */
function restoreMainQueue(
    library: Track[],
    byId: Map<string, Track>
): {
    tracks: Track[];
    source: PlaybackSource | null;
    shuffleOrder: number[] | null;
    shuffleRecipe: ShuffleRecipe | null;
} {
    const snapshot = loadQueueSnapshot();

    if (!snapshot) {
        return { tracks: library, source: ALL_SONGS_SOURCE, shuffleOrder: null, shuffleRecipe: null };
    }

    if (!snapshot.shuffleOrder) {
        return {
            tracks: resolveTracks(snapshot.trackIds, byId),
            source: snapshot.source,
            shuffleOrder: null,
            shuffleRecipe: null,
        };
    }

    // Tracks removed from the library since are dropped, which shifts the
    // indices after them; remap the shuffle order to match.
    const tracks: Track[] = [];
    const newIndex = new Map<number, number>();

    snapshot.trackIds.forEach((id, oldIndex) => {
        const track = byId.get(id);

        if (track) {
            newIndex.set(oldIndex, tracks.length);
            tracks.push(track);
        }
    });

    const shuffleOrder = snapshot.shuffleOrder.flatMap(i => newIndex.get(i) ?? []);

    // The recipe drops the same tracks, so it still recreates the order.
    const shuffleRecipe = snapshot.shuffleRecipe
        ? dropFromRecipe(snapshot.shuffleRecipe, id => !byId.has(id))
        : null;

    return {
        tracks,
        source: snapshot.source,
        shuffleOrder,
        shuffleRecipe,
    };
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

    // Sets the flag even when there's no queue to restore, so the next
    // source played is shuffled.
    controller.setShuffle(settings.shuffle);
    controller.setLooping(settings.looping);
    controller.setRepeatOne(settings.repeatOne);
    void applyCacheLimit();
    void applySongQuality();

    try {
        await controller.setVolume(settings.volume);
    } catch (error) {
        console.error(`Failed to restore volume: ${error}`);
    }

    try {
        await applyAudioEffects();
    } catch (error) {
        console.error(`Failed to restore equalizer settings: ${error}`);
    }

    // With a server, connect first (briefly: offline, the saved copy of its
    // library loads and the connection keeps trying in the background).
    if (settings.server) {
        await Promise.race([connectServer(), new Promise(resolve => setTimeout(resolve, STARTUP_CONNECT_WAIT_MS))]);
    }
    await syncActiveServer();

    const serverLibrary = settings.server !== null;

    if (settings.musicFolder || serverLibrary) {
        try {
            const library = await useLibraryStore.getState().refresh();
            const byUri = new Map(library.map(track => [track.uri, track]));
            const { byId } = useLibraryStore.getState();
            const { tracks, source, shuffleOrder, shuffleRecipe } = restoreMainQueue(library, byId);

            // Priority tracks no longer in the library are dropped.
            const priorityTracks = settings.priorityQueueUris.flatMap(
                uri => byUri.get(uri) ?? []
            );

            const priorityCurrent =
                settings.playingFromPriority && settings.currentTrackUri
                    ? byUri.get(settings.currentTrackUri) ?? null
                    : null;

            // The saved main index points into the order the queue was
            // playing in, which is the shuffled order when one was saved.
            const playingOrder = shuffleOrder
                ? shuffleOrder.map(i => tracks[i])
                : tracks;
            let mainIndex = findMainIndex(playingOrder, settings);

            // A shuffled order was saved but shuffle is now off: resume from
            // the same track in the original order.
            if (shuffleOrder && !settings.shuffle && mainIndex >= 0) {
                mainIndex = shuffleOrder[mainIndex];
            }

            const hasSavedPosition = mainIndex >= 0 || priorityCurrent;

            controller.queue.restore(
                tracks,
                Math.max(mainIndex, 0),
                tracks.length > 0 ? source : null,
                priorityTracks,
                priorityCurrent,
                settings.shuffle,
                shuffleOrder,
                shuffleRecipe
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
            console.error(`Failed to restore the library: ${error}`);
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
