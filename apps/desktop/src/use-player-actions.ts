import { useMemo } from "react";
import type { PlaybackSource, Track } from "@music/shared-types";
import { PlaybackState } from "./enums/PlaybackState";
import type { PlaybackControllerDesktop } from "./playback-controller";
import type { PlayerActions } from "./components/player-controls/PlayerControls";
import type { QueueActions } from "./components/queue/queue";
import { mergeSettings } from "./settings";

/** Saves the newly selected track as current, starting from the beginning. */
function saveTrackStart(controller: PlaybackControllerDesktop) {
    const track = controller.queue.getCurrentTrack();

    if (track) {
        mergeSettings({ currentTrackUri: track.uri, positionSeconds: 0 });
    }
}

/** Actions for pages that list tracks (songs, playlists, liked songs). */
export interface LibraryActions {
    /** Replaces the main queue with `tracks` and plays from `startIndex`. */
    playTracks: (source: PlaybackSource, tracks: Track[], startIndex: number) => void;
    addToQueue: (track: Track) => void;
    /** Queues `track` to play right after the current one. */
    playNext: (track: Track) => void;
    /** Turns shuffle on and plays `tracks` from a random one. */
    playShuffled: (source: PlaybackSource, tracks: Track[]) => void;
}

export type AllPlayerActions = ReturnType<typeof usePlayerActions>;

/**
 * Builds the player, queue and library action objects. They are created once per
 * controller and read live state from `controller.getSnapshot()`, so they stay
 * referentially stable and memoized consumers don't re-render.
 */
export function usePlayerActions(controller: PlaybackControllerDesktop) {
    return useMemo(() => {
        const togglePlayback = async () => {
            const { state, position } = controller.getSnapshot();

            switch (state) {
                case PlaybackState.PLAYING:
                    await controller.pause();

                    mergeSettings({
                        positionSeconds: position,
                        currentTrackUri:
                            controller.queue.getCurrentTrack()?.uri ?? null,
                    });

                    break;

                case PlaybackState.PAUSED:
                    void controller.resume();
                    break;

                case PlaybackState.STOPPED:
                    void controller.play();
                    break;
            }
        };

        const player: PlayerActions = {
            togglePlayback: () => void togglePlayback(),
            previous: () => void controller.previous(),
            next: () => void controller.next(),
            cycleRepeat: () => mergeSettings(controller.cycleRepeat()),
            toggleShuffle: () => {
                const shuffle = !controller.getSnapshot().shuffle;

                controller.setShuffle(shuffle);
                mergeSettings({ shuffle });
            },
            setVolume: volume => {
                void controller.setVolume(volume);
                mergeSettings({ volume });
            },
        };

        const queue: QueueActions = {
            playMain: async index => {
                await controller.selectTrack(index);
                saveTrackStart(controller);
            },
            playPriority: async entryId => {
                await controller.playPriorityEntry(entryId);
                saveTrackStart(controller);
            },
            togglePlayback: player.togglePlayback,
            addToQueue: track => controller.addToQueue(track),
            removeFromQueue: entryId => controller.removeFromQueue(entryId),
            clearQueued: () => controller.clearQueued(),
            moveQueued: (entryId, toIndex) => controller.moveQueued(entryId, toIndex),
            moveUpcoming: (from, to) => controller.moveUpcoming(from, to),
            queueUpcoming: (index, position) => controller.queueUpcoming(index, position),
            removeUpcoming: index => controller.removeUpcoming(index),
        };

        const library: LibraryActions = {
            playTracks: async (source, tracks, startIndex) => {
                await controller.playSource(source, tracks, startIndex);
                saveTrackStart(controller);
            },
            addToQueue: queue.addToQueue,
            playNext: track => controller.playNext(track),
            playShuffled: async (source, tracks) => {
                if (tracks.length === 0) return;

                controller.setShuffle(true);
                mergeSettings({ shuffle: true });
                await controller.playSource(source, tracks, Math.floor(Math.random() * tracks.length));
                saveTrackStart(controller);
            },
        };

        return { player, queue, library };
    }, [controller]);
}
