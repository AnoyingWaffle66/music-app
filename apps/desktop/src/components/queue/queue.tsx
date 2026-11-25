import { memo, useEffect, useRef, useState } from "react";
import type { Track } from "@music/shared-types";
import { CoverArt } from "../cover-art/CoverArt";
import "./queue.css";

interface QueueProps {
    className?: string;
    tracks: Track[];
    currentIndex: number;
    isLooping: boolean;
    onSelect: (index: number) => void;
}

function QueueComponent({
    className,
    tracks,
    currentIndex,
    isLooping,
    onSelect
}: QueueProps) {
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
        <section className={`queue ${className ?? ""}`}>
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
        </section>
    );
}

export const Queue = memo(QueueComponent, (prev, next) => {
    if (prev.className !== next.className) return false;
    if (prev.tracks !== next.tracks) return false;
    if (prev.currentIndex !== next.currentIndex) return false;
    if (prev.isLooping !== next.isLooping) return false;
    if (prev.onSelect !== next.onSelect) return false;
    return true;
});
