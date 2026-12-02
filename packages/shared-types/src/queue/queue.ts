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
