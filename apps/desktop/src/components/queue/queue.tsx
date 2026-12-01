import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Track } from "@music/shared-types";
import type { QueueEntry } from "@music/queue";
import { ContextMenu, type MenuAnchor } from "../context-menu/ContextMenu";
import { QueueRow } from "./QueueRow";
import { buildListItems, getQueueMenuItems } from "./queue-items";
import { useAutoHideScrollbar } from "./use-auto-hide-scrollbar";
import type { QueueActions, QueueRowData } from "./types";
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
                                            {item.label}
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
                                        />
                                    )}
                                </div>
                            );
                        })}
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
