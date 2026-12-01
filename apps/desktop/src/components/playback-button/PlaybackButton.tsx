import { PlaybackState } from "../../enums/PlaybackState";
import { PauseFilledIcon, PlayFilledIcon } from "../icons/icons";

export interface PlaybackButtonProps {
    state: PlaybackState;
    onClick: () => void;
}

export const PlaybackButton = ({
    state,
    onClick
}: PlaybackButtonProps) => {
    const isPlaying = state === PlaybackState.PLAYING;

    return (
        <button
            className="playback-button"
            onClick={onClick}
            aria-label={isPlaying ? "Pause" : "Play"}
            title={isPlaying ? "Pause" : "Play"}
        >
            {isPlaying ? <PauseFilledIcon /> : <PlayFilledIcon />}
        </button>
    );
};
