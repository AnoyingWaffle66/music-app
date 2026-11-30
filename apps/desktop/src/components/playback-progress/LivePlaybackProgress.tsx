import { useCallback } from "react";
import type {
    PlaybackControllerDesktop,
    PlaybackSnapshot,
} from "../../playback-controller";
import { usePlaybackSelector } from "../../use-playback";
import { mergeSettings } from "../../settings";
import { PlaybackProgressDisplay } from "./PlaybackProgressDisplay";

const selectProgress = (snapshot: PlaybackSnapshot) => ({
    position: snapshot.position,
    duration: snapshot.duration,
});

interface LivePlaybackProgressProps {
    controller: PlaybackControllerDesktop;
    compact?: boolean;
}

/**
 * The only component subscribed to playback position, so position ticks
 * re-render the progress bar and nothing else.
 */
export function LivePlaybackProgress({
    controller,
    compact,
}: LivePlaybackProgressProps) {
    const { position, duration } = usePlaybackSelector(controller, selectProgress);

    const handleSeek = useCallback(
        (value: number) => controller.previewPosition(value),
        [controller]
    );

    const handleSeekComplete = useCallback(
        (value: number) => {
            void controller.seek(value);
            mergeSettings({ positionSeconds: value });
        },
        [controller]
    );

    return (
        <PlaybackProgressDisplay
            position={position}
            duration={duration}
            onSeek={handleSeek}
            onSeekComplete={handleSeekComplete}
            compact={compact}
        />
    );
}
