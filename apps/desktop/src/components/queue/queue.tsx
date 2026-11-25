import { memo, useEffect, useRef, useState } from "react";
import type { Track } from "@music/shared-types";
import { CoverArt } from "../cover-art/CoverArt";
import "./queue.css";

interface QueueContentProps {
    tracks: Track[];
    currentIndex: number;
    isLooping: boolean;
    onSelect: (index: number) => void;
}

interface QueueWrapperProps {
    className?: string;
    tracks: Track[];
    currentIndex: number;
    isLooping: boolean;
    onSelect: (index: number) => void;
}

function QueueContent({
    tracks,
    currentIndex,
    isLooping,
    onSelect
}: QueueContentProps) {
    const [isScrolling, setIsScrolling] = useState(false);
    const scrollTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

    const handleScroll = () => {
        setIsScrolling(true);

        if (scrollTimeout.current) {
            clearTimeout(scrollTimeout.current);
        }

        scrollTimeout.current = setTimeout(() => {
            setIsScrolling(false);
            scrollTimeout.current = null;
        }, 2000);
    };

    useEffect(() => {
        return () => {
            if (scrollTimeout.current) {
                clearTimeout(scrollTimeout.current);
            }
        };
    }, []);

    // Compute display order: the currently playing track renders at the top.
    // Tracks below it in the Track[] follow in playback order. When looping is
    // enabled, tracks above the current track wrap around to the bottom since
    // they come up next; otherwise they are omitted as they have already played.
    const displayTracks: { track: Track; originalIndex: number; displayPosition: number }[] = [];

    if (currentIndex >= 0 && currentIndex < tracks.length) {
        const current = tracks[currentIndex];
        const after = tracks.slice(currentIndex + 1);

        const orderedTracks = [current, ...after];

        if (isLooping) {
            orderedTracks.push(...tracks.slice(0, currentIndex));
        }

        orderedTracks.forEach((track, displayPosition) => {
            const originalIndex = tracks.indexOf(track);
            displayTracks.push({ track, originalIndex, displayPosition });
        });
    } else {
        tracks.forEach((track, originalIndex) => {
            displayTracks.push({ track, originalIndex, displayPosition: originalIndex });
        });
    }

    return (
        <>
            <h2>Queue</h2>

            {tracks.length === 0 ? (
                <div className="queue__empty">
                    No tracks in queue
                </div>
            ) : (
                <div
                    className={`queue__list ${
                        isScrolling ? "queue__list--scrolling" : ""
                    }`}
                    onScroll={handleScroll}
                >
                    {displayTracks.map(({ track, originalIndex, displayPosition }) => {
                        const isPlaying = originalIndex === currentIndex;

                        return (
                            <button
                                key={track.id}
                                className={`queue__item ${
                                    isPlaying ? "queue__item--active" : ""
                                }`}
                                onClick={() => onSelect(originalIndex)}
                                aria-current={isPlaying ? "true" : undefined}
                            >
                                <span className="queue__number">
                                    {displayPosition + 1}
                                </span>

                                <CoverArt
                                    src={track.coverArt}
                                    width={48}
                                    height={48}
                                    className="queue__artwork"
                                />

                                <div className="queue__info">
                                    <span className="queue__title">
                                        {track.title}
                                    </span>
                                    {track.artist && (
                                        <span className="queue__artist">
                                            {track.artist}
                                        </span>
                                    )}
                                </div>

                                {isPlaying && (
                                    <span className="queue__playing">
                                        Playing
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}
        </>
    );
}

// Memoized on data-only props so toggling visibility (className) does NOT
// re-render the track list. The wrapper handles the className transition
// independently and immediately.
const MemoizedQueueContent = memo(
    QueueContent,
    (prev, next) => {
        if (prev.tracks !== next.tracks) return false;
        if (prev.currentIndex !== next.currentIndex) return false;
        if (prev.isLooping !== next.isLooping) return false;
        if (prev.onSelect !== next.onSelect) return false;
        return true;
    }
);

function QueueWrapper({
    className,
    tracks,
    currentIndex,
    isLooping,
    onSelect
}: QueueWrapperProps) {
    return (
        <section className={`queue ${className ?? ""}`}>
            <MemoizedQueueContent
                tracks={tracks}
                currentIndex={currentIndex}
                isLooping={isLooping}
                onSelect={onSelect}
            />
        </section>
    );
}

export const Queue = QueueWrapper;
