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
}

export type QueueRowData =
    | { kind: "current"; key: string; track: Track }
    | { kind: "priority"; key: string; track: Track; entryId: string }
    | { kind: "main"; key: string; track: Track; index: number };

/** One entry in the virtualized list: a track row or a section header. */
export type QueueListItem =
    | { type: "section"; key: string; label: string }
    | { type: "row"; key: string; row: QueueRowData; number: number };
