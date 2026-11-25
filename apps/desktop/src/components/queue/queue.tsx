
import { memo, useEffect, useRef, useState } from "react";
import type { Track } from "@music/shared-types";
import { CoverArt } from "../cover-art/CoverArt";
import "./queue.css";

interface QueueProps {
    tracks: Track[];
    currentIndex: number;
    onSelect: (index: number) => void;
}

function QueueComponent({
    tracks,
    currentIndex,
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

    return (
        <section className="queue">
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
                    {tracks.map((track, index) => {
                        const isPlaying = index === currentIndex;

                        return (
                            <button
                                key={track.id}
                                className={`queue__item ${
                                    isPlaying ? "queue__item--active" : ""
                                }`}
                                onClick={() => onSelect(index)}
                                aria-current={isPlaying ? "true" : undefined}
                            >
                                <span className="queue__number">
                                    {index + 1}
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
    if (prev.tracks !== next.tracks) return false;
    if (prev.currentIndex !== next.currentIndex) return false;
    if (prev.onSelect !== next.onSelect) return false;
    return true;
});
