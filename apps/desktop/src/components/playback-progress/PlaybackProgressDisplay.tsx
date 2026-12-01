
import { useState } from "react";
import Slider from "rc-slider";
import "./PlaybackProgressDisplay.css";

interface PlaybackProgressDisplayProps {
    position: number;
    duration: number;
    onSeek: (position: number) => void;
    onSeekComplete: (position: number) => void;
    /** Single-row layout with the times beside the bar (bottom bar). */
    compact?: boolean;
}

function formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) {
        seconds = 0;
    }

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.floor(seconds % 60);

    return `${minutes}:${remainingSeconds.toString().padStart(2, "0")}`;
}

export function PlaybackProgressDisplay({
    position,
    duration,
    onSeek,
    onSeekComplete,
    compact = false
}: PlaybackProgressDisplayProps) {
    const [hoverPosition, setHoverPosition] = useState<number | null>(null);

    const remaining = Math.max(0, duration - position);

    function handleMouseMove(e: React.MouseEvent<HTMLDivElement>) {
        if (duration <= 0) return;

        const bounds = e.currentTarget.getBoundingClientRect();

        const mouseX = Math.max(
            0,
            Math.min(e.clientX - bounds.left, bounds.width)
        );

        const percentage = mouseX / bounds.width;

        setHoverPosition(percentage * duration);
    }

    const hoverPercentage =
        hoverPosition !== null && duration > 0
            ? (hoverPosition / duration) * 100
            : 0;

    const positionPercentage =
        duration > 0 ? (position / duration) * 100 : 0;

    const previewWidth = Math.max(
        0,
        hoverPercentage - positionPercentage
    );

    return (
        <div
            className={`playback-progress ${
                compact ? "playback-progress--compact" : ""
            }`}
        >
            {compact ? (
                <span className="playback-progress__time">
                    {formatTime(position)}
                </span>
            ) : (
                <div className="playback-progress__times">
                    <span>{formatTime(position)}</span>
                    <span>{formatTime(remaining)}</span>
                </div>
            )}

            <div
                className="playback-progress__slider"
                onMouseMove={handleMouseMove}
                onMouseLeave={() => setHoverPosition(null)}
            >
                {hoverPosition !== null && (
                    <>
                        <div
                            className="playback-progress__preview-fill"
                            style={{
                                left: `${positionPercentage}%`,
                                width: `${previewWidth}%`
                            }}
                        />

                        <div
                            className="playback-progress__tooltip"
                            style={{
                                left: `${hoverPercentage}%`
                            }}
                        >
                            {formatTime(hoverPosition)}
                        </div>
                    </>
                )}

                <Slider
                    min={0}
                    max={Math.max(duration, 0.1)}
                    step={0.1}
                    value={Math.min(position, duration)}
                    onChange={(value) => onSeek(Number(value))}
                    onChangeComplete={(value) =>
                        onSeekComplete(Number(value))
                    }
                    disabled={duration <= 0}
                />
            </div>

            {compact && (
                <span className="playback-progress__time">
                    {formatTime(duration)}
                </span>
            )}
        </div>
    );
}
