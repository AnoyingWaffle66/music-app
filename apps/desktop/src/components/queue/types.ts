import type { Track } from "@music/shared-types";

/**
 * Stable callbacks the queue uses to drive playback. Pass a memoized object so
 * the queue list does not re-render on every parent render.
 */
export interface QueueActions {
    playMain: (index: number) => void;
    playPriority: (entryId: string) => void;
    togglePlayback: () => void;
    addToQueue: (track: Track) => void;
    removeFromQueue: (entryId: string) => void;
    /** Empties the queued ("Add to queue") songs. */
    clearQueued: () => void;
    /** Moves a queued entry to `toIndex` among the queued entries. */
    moveQueued: (entryId: string, toIndex: number) => void;
    /** Moves an upcoming song of the source; both are positions among the upcoming songs. */
    moveUpcoming: (from: number, to: number) => void;
    /** Takes the source's song at `index` into the queued songs, at `position`. */
    queueUpcoming: (index: number, position: number) => void;
    /** Takes the source's song at `index` out of what's coming up. */
    removeUpcoming: (index: number) => void;
}

export type QueueRowData =
    | { kind: "current"; key: string; track: Track }
    | { kind: "priority"; key: string; track: Track; entryId: string; position: number; count: number }
    | {
          kind: "main";
          key: string;
          track: Track;
          index: number;
          /**
           * Its place among the upcoming songs (what reordering and removing
           * work on), with `count` of them; null for the main song that a
           * playing queued song interrupted, which comes round again last.
           */
          position: number | null;
          count: number;
      };

/** One entry in the virtualized list: a track row or a section header. */
export type QueueListItem =
    | { type: "section"; key: string; label: string; clear?: boolean }
    | { type: "row"; key: string; row: QueueRowData; number: number };
