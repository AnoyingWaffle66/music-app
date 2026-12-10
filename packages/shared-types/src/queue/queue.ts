import { type Track } from "../track/track";

export interface TrackQueue {
  tracks: Track[];
}


/**
 * Where the main queue's tracks came from, shown as "Playing from …" and
 * persisted so the queue can be restored.
 */
export type PlaybackSourceKind = "library" | "search" | "playlist" | "liked" | "history";

export interface PlaybackSource {
    kind: PlaybackSourceKind;
    /** The playlist id for "playlist" sources. */
    id?: string;
    /** Display name, e.g. the playlist name or "All Songs". */
    name: string;
}

/** A change made to a shuffled main queue after it was shuffled. */
export type ShuffleEdit =
    /** Moved an upcoming track (positions in the upcoming list), with the current index then. */
    | { kind: "move"; current: number; from: number; to: number }
    /** Removed the upcoming track at `index` (in the playing order), with the current index then. */
    | { kind: "remove"; current: number; index: number }
    /** Removed every copy of a track (e.g. its file was deleted). */
    | { kind: "removeTrack"; id: string };

/**
 * Everything needed to recreate a shuffled main queue on another device: the
 * main queue (track ids, original order) when it was shuffled, the track put
 * first (the one playing then, or -1), the seed, and the edits since.
 */
export interface ShuffleRecipe {
    baseIds: string[];
    anchor: number;
    seed: number;
    edits: ShuffleEdit[];
}

/** The queue as a device reports it, so another device can take it over. */
export interface ReportedQueue {
    source: PlaybackSource | null;
    /** The main queue in play order (shuffled when shuffled). */
    trackIds: string[];
    /** Where in `trackIds` the main queue is. */
    index: number;
    /** Whether shuffle is on. */
    shuffled?: boolean;
    /** Set while shuffled: how to recreate the shuffled order exactly. */
    shuffle?: ShuffleRecipe | null;
    /** The "Add to queue" tracks, in the order they'll play. */
    priorityIds?: string[];
    /** The song playing is a queued ("Add to queue") one, not `trackIds[index]`. */
    fromPriority?: boolean;
}
