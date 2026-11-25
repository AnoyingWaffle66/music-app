
import { PlaybackState } from "../../enums/PlaybackState";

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
            {isPlaying ? (
                <svg viewBox="0 0 24 24">
                    <path d="M8 5h3v14H8zM15 5h3v14h-3z" />
                </svg>
            ) : (
                <svg viewBox="0 0 24 24">
                    <path d="M7 4.5v15l12-7.5z" />
                </svg>
            )}
        </button>
    );
};
