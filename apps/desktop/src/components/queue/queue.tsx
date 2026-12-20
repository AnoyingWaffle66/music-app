import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Track } from "@music/shared-types";
import type { QueueEntry } from "@music/queue";
import { ContextMenu, type MenuAnchor } from "../context-menu/ContextMenu";
import { pressedControl, useRowDrag } from "../track-list/use-row-drag";
import { QueueRow } from "./QueueRow";
import { buildListItems, getQueueMenuItems } from "./queue-items";
import { useAutoHideScrollbar } from "./use-auto-hide-scrollbar";
import type { QueueActions, QueueListItem, QueueRowData } from "./types";
import "./queue.css";

export type { QueueActions } from "./types";

interface QueueDataProps {
    tracks: Track[];
    currentIndex: number;
    priorityEntries: QueueEntry[];
    priorityCurrent: QueueEntry | null;
    isLooping: boolean;
    isPlaying: boolean;
    actions: QueueActions;
}

interface QueueWrapperProps extends QueueDataProps {
    className?: string;
}

// Estimates only; the virtualizer measures real heights after mounting.
const ROW_HEIGHT = 64; // 8px padding × 2 + 48px artwork
const SECTION_HEIGHT = 33;
const ROW_GAP = 2;
const OVERSCAN = 8;

// How long the scrollbar stays visible after scrolling stops.
const SCROLLBAR_HIDE_DELAY_MS = 2000;

/** Where rows can be dragged: the item indices of the queued and upcoming rows. */
interface DragRanges {
    /** First and last queued row, or null when nothing is queued. */
    priority: { first: number; last: number } | null;
    /** First and last upcoming row that can move, or null. */
    main: { first: number; last: number } | null;
}

function dragRanges(items: QueueListItem[]): DragRanges {
    let priority: DragRanges["priority"] = null;
    let main: DragRanges["main"] = null;

    items.forEach((item, index) => {
        if (item.type !== "row") return;

        if (item.row.kind === "priority") {
            priority = { first: priority?.first ?? index, last: index };
        } else if (item.row.kind === "main" && item.row.position !== null) {
            main = { first: main?.first ?? index, last: index };
        }
    });

    return { priority, main };
}

const clampSlot = (slot: number, range: { first: number; last: number }) =>
    Math.min(Math.max(slot, range.first), range.last + 1);

/** The row being dragged: queued rows move among themselves; upcoming ones also into the queued. */
function isDraggable(row: QueueRowData): boolean {
    return row.kind === "priority" || (row.kind === "main" && row.position !== null);
}

interface OpenMenu {
    rowKey: string;
    anchor: MenuAnchor;
    row: QueueRowData;
}

function QueueContent({
    tracks,
    currentIndex,
    priorityEntries,
    priorityCurrent,
    isLooping,
    isPlaying,
    actions,
}: QueueDataProps) {
    const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
    const listRef = useRef<HTMLDivElement>(null);

    const showScrollbar = useAutoHideScrollbar(
        listRef,
        "queue__list--scrolling",
        SCROLLBAR_HIDE_DELAY_MS
    );

    // Rebuilt only when the queue itself changes. Play/pause, scrolling and
    // opening a menu reuse the same row objects, so memoized rows bail out.
    const items = useMemo(
        () =>
            buildListItems(
                tracks,
                currentIndex,
                priorityEntries,
                priorityCurrent,
                isLooping
            ),
        [tracks, currentIndex, priorityEntries, priorityCurrent, isLooping]
    );

    const virtualizer = useVirtualizer({
        count: items.length,
        getScrollElement: () => listRef.current,
        estimateSize: index =>
            items[index].type === "section" ? SECTION_HEIGHT : ROW_HEIGHT,
        getItemKey: index => items[index].key,
        gap: ROW_GAP,
        overscan: OVERSCAN,
    });

    const closeMenu = useCallback(() => setOpenMenu(null), []);

    const ranges = useMemo(() => dragRanges(items), [items]);

    /** The slot for a drop at `slot`, kept to where the dragged row can go. */
    const allowedSlot = useCallback(
        (slot: number, from: number) => {
            const item = items[from];

            if (item?.type !== "row") return from;

            const { priority, main } = ranges;

            if (item.row.kind === "priority") return priority ? clampSlot(slot, priority) : from;

            // An upcoming song dragged up past "Next up" joins the queued songs.
            if (priority && slot <= priority.last + 1) return clampSlot(slot, priority);

            return main ? clampSlot(slot, main) : from;
        },
        [items, ranges]
    );

    const slotAt = useCallback(
        (y: number, from: number) => {
            const item = virtualizer.getVirtualItemForOffset(Math.max(y, 0));
            let slot = items.length;

            if (y <= 0) slot = 0;
            else if (item) slot = y < item.start + item.size / 2 ? item.index : item.index + 1;

            return allowedSlot(slot, from);
        },
        [virtualizer, items, allowedSlot]
    );

    /** The dragged row's key: the queue may change under a drag (a song ends). */
    const draggedKey = useRef<string | null>(null);

    const dropSlot = useCallback(
        (from: number, slot: number) => {
            const item = items[from];

            if (item?.type !== "row" || item.key !== draggedKey.current) return;

            const { row } = item;
            const { priority, main } = ranges;
            /** Where a row at `first + from` lands among rows from `first`, dropped at `slot`. */
            const target = (first: number, at: number) => (slot > at ? slot - 1 : slot) - first;

            if (row.kind === "priority" && priority) {
                const to = target(priority.first, from);

                if (to !== row.position) actions.moveQueued(row.entryId, to);
            } else if (row.kind === "main" && row.position !== null) {
                if (priority && slot <= priority.last + 1) {
                    actions.queueUpcoming(row.index, slot - priority.first);
                } else if (main) {
                    const to = target(main.first, from);

                    if (to !== row.position) actions.moveUpcoming(row.position, to);
                }
            }
        },
        [items, ranges, actions]
    );

    const { drag, startDrag } = useRowDrag({
        listRef,
        rowCount: items.length,
        rowHeight: ROW_HEIGHT,
        onDrop: () => {},
        slotAt,
        onDropSlot: dropSlot,
    });

    const handleDragStart = useCallback(
        (index: number, event: React.PointerEvent) => {
            // Not on a button (no drag starts there either): pressing More
            // options would close its menu, and the click would reopen it.
            if (!pressedControl(event)) setOpenMenu(null);
            draggedKey.current = items[index]?.key ?? null;
            startDrag(index, event);
        },
        [startDrag, items]
    );

    // No line where the row already is.
    const dropLine =
        drag && drag.slot !== drag.from && drag.slot !== drag.from + 1
            ? drag.slot < items.length
                ? (virtualizer.measurementsCache[drag.slot]?.start ?? 0) - ROW_GAP / 2
                : virtualizer.getTotalSize()
            : null;

    // The "More options" button toggles; a right-click always (re)opens at the
    // cursor.
    const showMenu = useCallback((row: QueueRowData, anchor: MenuAnchor) => {
        setOpenMenu(prev =>
            anchor instanceof HTMLElement && prev?.rowKey === row.key
                ? null
                : { rowKey: row.key, anchor, row }
        );
    }, []);

    const handleScroll = () => {
        showScrollbar();

        // A fixed-position menu would drift away from its row while scrolling.
        setOpenMenu(null);
    };

    // Rows shift when the queue changes (track advanced, entry removed, ...),
    // which would leave the menu pointing at the wrong row or a removed one.
    useEffect(() => {
        setOpenMenu(null);
    }, [items]);

    return (
        <>
            <h2>Queue</h2>

            {items.length === 0 ? (
                <div className="queue__empty">No tracks in queue</div>
            ) : (
                <div
                    ref={listRef}
                    className="queue__list"
                    onScroll={handleScroll}
                >
                    <div
                        className="queue__viewport"
                        style={{ height: virtualizer.getTotalSize() }}
                    >
                        {virtualizer.getVirtualItems().map(virtualItem => {
                            const item = items[virtualItem.index];

                            return (
                                <div
                                    key={virtualItem.key}
                                    ref={virtualizer.measureElement}
                                    data-index={virtualItem.index}
                                    className="queue__virtual-item"
                                    style={{
                                        transform: `translateY(${virtualItem.start}px)`,
                                    }}
                                >
                                    {item.type === "section" ? (
                                        <div className="queue__section">
                                            <span>{item.label}</span>
                                            {item.clear && (
                                                <button
                                                    className="queue__clear"
                                                    onClick={actions.clearQueued}
                                                    title="Remove every queued song"
                                                >
                                                    Clear
                                                </button>
                                            )}
                                        </div>
                                    ) : (
                                        <QueueRow
                                            row={item.row}
                                            number={item.number}
                                            isPlaying={
                                                item.row.kind === "current" &&
                                                isPlaying
                                            }
                                            isMenuOpen={
                                                openMenu?.rowKey === item.key
                                            }
                                            actions={actions}
                                            onShowMenu={showMenu}
                                            index={virtualItem.index}
                                            isDragging={drag?.from === virtualItem.index}
                                            onDragStart={
                                                isDraggable(item.row) ? handleDragStart : undefined
                                            }
                                        />
                                    )}
                                </div>
                            );
                        })}

                        {dropLine !== null && (
                            <div
                                className="queue__drop-indicator"
                                style={{ transform: `translateY(${dropLine}px)` }}
                            />
                        )}
                    </div>
                </div>
            )}

            {openMenu && (
                <ContextMenu
                    anchor={openMenu.anchor}
                    items={getQueueMenuItems(openMenu.row, actions)}
                    onClose={closeMenu}
                />
            )}
        </>
    );
}

// Memoized on data-only props so toggling visibility (className) does NOT
// re-render the track list. All props are expected to be referentially
// stable between unrelated renders.
const MemoizedQueueContent = memo(QueueContent);

function QueueWrapper({ className, ...data }: QueueWrapperProps) {
    return (
        <section className={`queue ${className ?? ""}`}>
            <MemoizedQueueContent {...data} />
        </section>
    );
}

export const Queue = QueueWrapper;
