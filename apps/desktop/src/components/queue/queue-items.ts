import type { Track } from "@music/shared-types";
import type { QueueEntry } from "@music/queue";
import { addToPlaylistItem, goToItems, likeItem } from "../../track-actions";
import { coverMenuItems } from "../../track-edit-actions";
import type { ContextMenuItem } from "../context-menu/ContextMenu";
import type { QueueActions, QueueListItem, QueueRowData } from "./types";

/**
 * Main-queue rows are keyed by position: a playlist may hold the same track
 * twice, so track ids aren't unique. Each index appears at most once (the
 * current main track is never also listed under "Next up").
 */
const mainKey = (index: number) => `main:${index}`;

/**
 * Builds the display order:
 *   1. the current track (priority or main)
 *   2. priority entries ("Next in queue")
 *   3. the remaining main queue ("Next up"), wrapping when looping
 */
export function buildRows(
    tracks: Track[],
    currentIndex: number,
    priorityEntries: QueueEntry[],
    priorityCurrent: QueueEntry | null,
    isLooping: boolean
) {
    const hasMainCurrent = currentIndex >= 0 && currentIndex < tracks.length;
    let current: QueueRowData | null = null;

    if (priorityCurrent) {
        current = {
            kind: "current",
            key: priorityCurrent.entryId,
            track: priorityCurrent.track,
        };
    } else if (hasMainCurrent) {
        current = {
            kind: "current",
            key: mainKey(currentIndex),
            track: tracks[currentIndex],
        };
    }

    const priority: QueueRowData[] = priorityEntries.map((entry, position) => ({
        kind: "priority",
        key: entry.entryId,
        track: entry.track,
        entryId: entry.entryId,
        position,
        count: priorityEntries.length,
    }));

    const mainIndices: number[] = [];

    if (hasMainCurrent) {
        for (let i = currentIndex + 1; i < tracks.length; i++) {
            mainIndices.push(i);
        }

        if (isLooping) {
            // While a priority track plays, the main track at currentIndex
            // has already played and comes around again at the end.
            const wrapEnd = priorityCurrent ? currentIndex : currentIndex - 1;

            for (let i = 0; i <= wrapEnd; i++) {
                mainIndices.push(i);
            }
        }
    } else {
        for (let i = 0; i < tracks.length; i++) {
            mainIndices.push(i);
        }
    }

    // Every main row is an upcoming song, in the same order, except the
    // current main song coming round again after a queued song interrupted it.
    const upcomingCount = mainIndices.filter(index => index !== currentIndex).length;

    const main: QueueRowData[] = mainIndices.map((index, offset) => ({
        kind: "main",
        key: mainKey(index),
        track: tracks[index],
        index,
        position: index === currentIndex ? null : offset,
        count: upcomingCount,
    }));

    return { current, priority, main };
}

/** Flattens the rows and section headers into one list for virtualization. */
export function buildListItems(
    tracks: Track[],
    currentIndex: number,
    priorityEntries: QueueEntry[],
    priorityCurrent: QueueEntry | null,
    isLooping: boolean
): QueueListItem[] {
    const { current, priority, main } = buildRows(
        tracks,
        currentIndex,
        priorityEntries,
        priorityCurrent,
        isLooping
    );

    const items: QueueListItem[] = [];
    let number = 0;

    const pushRow = (row: QueueRowData) => {
        items.push({ type: "row", key: row.key, row, number: ++number });
    };

    const showSections = priority.length > 0;

    if (current) pushRow(current);

    if (showSections) {
        items.push({ type: "section", key: "section:priority", label: "Next in queue", clear: true });
    }
    priority.forEach(pushRow);

    if (showSections && main.length > 0) {
        items.push({ type: "section", key: "section:main", label: "Next up" });
    }
    main.forEach(pushRow);

    return items;
}

/** The "More options" menu entries for a queue row. */
export function getQueueMenuItems(
    row: QueueRowData,
    actions: QueueActions
): ContextMenuItem[] {
    const items: ContextMenuItem[] = [
        addToPlaylistItem(row.track),
        likeItem(row.track),
        ...goToItems(row.track),
        ...coverMenuItems(row.track),
    ];

    // Menu equivalents of drag-to-reorder, so the queue can also be edited
    // from the keyboard.
    if (row.kind === "priority") {
        const { entryId, position, count } = row;

        items.push(
            { label: "Move up", onSelect: () => actions.moveQueued(entryId, position - 1), disabled: position <= 0 },
            { label: "Move down", onSelect: () => actions.moveQueued(entryId, position + 1), disabled: position >= count - 1 },
            { label: "Remove from queue", onSelect: () => actions.removeFromQueue(entryId) }
        );
    }

    if (row.kind === "main" && row.position !== null) {
        const { index, position, count } = row;

        items.push(
            { label: "Play next", onSelect: () => actions.queueUpcoming(index, 0) },
            { label: "Move up", onSelect: () => actions.moveUpcoming(position, position - 1), disabled: position <= 0 },
            { label: "Move down", onSelect: () => actions.moveUpcoming(position, position + 1), disabled: position >= count - 1 },
            { label: "Remove from queue", onSelect: () => actions.removeUpcoming(index) }
        );
    }

    return items;
}
