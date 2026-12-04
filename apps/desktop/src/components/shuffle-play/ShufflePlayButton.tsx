import type { PlaybackSource, Track } from "@music/shared-types";
import { usePlayback } from "../../playback-context";
import { ShuffleIcon } from "../icons/icons";

/** "Shuffle": turns shuffle on and plays `tracks` from a random one. */
export function ShufflePlayButton({
    source,
    tracks,
    title,
}: {
    source: PlaybackSource;
    tracks: Track[];
    /** What's shuffled, for the tooltip. */
    title: string;
}) {
    const { actions } = usePlayback();

    return (
        <button
            className="button button--secondary page__icon-button"
            onClick={() => actions.library.playShuffled(source, tracks)}
            disabled={tracks.length === 0}
            title={`Shuffle ${title}`}
        >
            <ShuffleIcon />
            Shuffle
        </button>
    );
}
