import { memo } from "react";
import { PlaybackState } from "../../enums/PlaybackState";
import { PlaybackButton } from "../playback-button/PlaybackButton";
import { IconButton } from "../icon-button/IconButton";
import {
    NextIcon,
    PreviousIcon,
    QueueIcon,
    RepeatIcon,
    ShuffleIcon,
} from "../icons/icons";
import { LikeButton } from "../like-button/LikeButton";
import { VolumeControl } from "./VolumeControl";

/**
 * Stable callbacks the controls use to drive playback. Pass a memoized object
 * so the controls do not re-render on every parent render.
 */
export interface PlayerActions {
    togglePlayback: () => void;
    previous: () => void;
    next: () => void;
    toggleLooping: () => void;
    toggleShuffle: () => void;
    setVolume: (volume: number) => void;
}

interface PlayerControlsProps {
    state: PlaybackState;
    volume: number;
    looping: boolean;
    shuffle: boolean;
    hasTracks: boolean;
    currentTrackId: string | undefined;
    queueVisible: boolean;
    onToggleQueue: () => void;
    actions: PlayerActions;
}

export const PlayerControls = memo(function PlayerControls({
    state,
    volume,
    looping,
    shuffle,
    hasTracks,
    currentTrackId,
    queueVisible,
    onToggleQueue,
    actions,
}: PlayerControlsProps) {
    return (
        <div className="player-controls">
            <div className="player-controls__left">
                <LikeButton trackId={currentTrackId} />
            </div>

            <div className="player-controls__center">
                <IconButton
                    label="Toggle repeat"
                    className="repeat-button"
                    active={looping}
                    onClick={actions.toggleLooping}
                >
                    <RepeatIcon />
                </IconButton>

                <IconButton
                    label="Previous track"
                    onClick={actions.previous}
                    disabled={!hasTracks}
                >
                    <PreviousIcon />
                </IconButton>

                <PlaybackButton state={state} onClick={actions.togglePlayback} />

                <IconButton
                    label="Next track"
                    onClick={actions.next}
                    disabled={!hasTracks}
                >
                    <NextIcon />
                </IconButton>

                <IconButton
                    label="Toggle shuffle"
                    className="shuffle-button"
                    active={shuffle}
                    onClick={actions.toggleShuffle}
                >
                    <ShuffleIcon />
                </IconButton>

                <IconButton
                    label="Toggle queue"
                    className="queue-button"
                    active={queueVisible}
                    onClick={onToggleQueue}
                >
                    <QueueIcon />
                </IconButton>
            </div>

            <div className="player-controls__right">
                <VolumeControl volume={volume} onChange={actions.setVolume} />
            </div>
        </div>
    );
});
