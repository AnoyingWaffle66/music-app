
import type { Track } from "@music/shared-types";
import "./Queue.css";

interface QueueProps {
    tracks: Track[];
    currentIndex: number;
    onSelect: (index: number) => void;
}

export function Queue({
    tracks,
    currentIndex,
    onSelect
}: QueueProps) {
    return (
        <section className="queue">
            <h2>Queue</h2>

            {tracks.length === 0 ? (
                <div className="queue__empty">
                    No tracks in queue
                </div>
            ) : (
                <div className="queue__list">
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

                                <span className="queue__title">
                                    {track.title}
                                </span>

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
