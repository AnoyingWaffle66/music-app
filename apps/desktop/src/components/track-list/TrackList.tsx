import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Track } from "@music/shared-types";
import { PlaybackState } from "../../enums/PlaybackState";
import type { PlaybackSnapshot } from "../../playback-controller";
import { usePlayback } from "../../playback-context";
import { usePlaybackSelector } from "../../use-playback";
import {
    ContextMenu,
    pointFromEvent,
    type ContextMenuItem,
    type MenuAnchor,
} from "../context-menu/ContextMenu";
import { CoverArt } from "../cover-art/CoverArt";
import { DownloadIcon, MoreIcon, PauseIcon, PlayIcon } from "../icons/icons";
import { IconButton } from "../icon-button/IconButton";
import { ProgressRing } from "../progress-ring/ProgressRing";
import { LikeButton } from "../like-button/LikeButton";
import { formatDuration } from "../../format";
import { restoreDeletedSong, useRestoreStatus } from "../../deleted-song-actions";
import type { DeletedSong } from "../../stores/deleted-songs-store";
import { navigate } from "../../stores/ui-store";
import { pressedControl, useRowDrag } from "./use-row-drag";
import { useUnplayableOffline } from "../../server/offline-playlists";
import "./TrackList.css";

export interface TrackListRow {
    /** Unique within the list (playlist entry id, or track id). */
    key: string;
    /** null when the track is no longer in the library. */
    track: Track | null;
    /** Set for playlist rows. */
    entryId?: string;
    /** Set (with a null track) for a song the user deleted from the library. */
    deleted?: DeletedSong;
    /** Makes this a section heading (e.g. "Deleted songs") instead of a song. */
    heading?: string;
}

interface TrackListProps {
    rows: TrackListRow[];
    emptyMessage: string;
    /** Plays the row at `index`. Never called for unavailable, deleted or heading rows. */
    onPlay: (index: number) => void;
    /** Page-specific entries; "Play" is added in front for available rows. */
    getMenuItems: (row: TrackListRow) => ContextMenuItem[];
    /**
     * Enables drag-to-reorder. `to` is the row's index after the move.
     */
    onReorder?: (from: number, to: number) => void;
    /**
     * With `onReorder`: only the first this many rows can be dragged or
     * dropped between (rows after them, like a "Deleted songs" section, stay
     * put). Defaults to every row.
     */
    reorderableCount?: number;
    /**
     * Scroll with this element (the page around the list) instead of on its
     * own, for content above the list that scrolls away with it.
     */
    scrollParentRef?: RefObject<HTMLElement | null>;
}

/**
 * How far the list starts below the top of `parentRef`'s content (0 without
 * one), kept current as things above it change size.
 */
function useOffsetInParent(
    listRef: RefObject<HTMLElement | null>,
    parentRef: RefObject<HTMLElement | null> | undefined,
    /** Whether the list is shown (an empty list renders only a message). */
    shown: boolean
): number {
    const [offset, setOffset] = useState(0);

    useLayoutEffect(() => {
        const parent = parentRef?.current;
        const list = listRef.current;
        if (!parent || !list) return;

        const measure = () =>
            setOffset(list.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop);

        const observer = new ResizeObserver(measure);
        observer.observe(parent);
        for (const child of parent.children) observer.observe(child);
        measure();
        return () => observer.disconnect();
    }, [listRef, parentRef, shown]);

    return offset;
}

const ROW_HEIGHT = 56;
const OVERSCAN = 10;

const selectNowPlaying = (snapshot: PlaybackSnapshot) => ({
    state: snapshot.state,
    queueVersion: snapshot.queueVersion,
});

interface OpenMenu {
    key: string;
    anchor: MenuAnchor;
    row: TrackListRow;
    index: number;
}

/**
 * Virtualized song table. Rows are memoized; only the row for the current
 * track re-renders on play/pause.
 */
export function TrackList({
    rows,
    emptyMessage,
    onPlay,
    getMenuItems,
    onReorder,
    reorderableCount,
    scrollParentRef,
}: TrackListProps) {
    const { controller, actions } = usePlayback();
    const { state } = usePlaybackSelector(controller, selectNowPlaying);
    const currentTrackId = controller.queue.getCurrentTrack()?.id;
    const isPlaying = state === PlaybackState.PLAYING;

    const listRef = useRef<HTMLDivElement>(null);
    const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);

    const scrollMargin = useOffsetInParent(listRef, scrollParentRef, rows.length > 0);

    const virtualizer = useVirtualizer({
        count: rows.length,
        getScrollElement: () => scrollParentRef?.current ?? listRef.current,
        scrollMargin,
        estimateSize: () => ROW_HEIGHT,
        getItemKey: index => rows[index].key,
        overscan: OVERSCAN,
    });

    // Rows shift when the list changes (search, removal), which would leave
    // the menu pointing at the wrong row.
    useEffect(() => setOpenMenu(null), [rows]);

    // Scrolling the page moves the rows away from an open menu.
    useEffect(() => {
        const parent = scrollParentRef?.current;
        if (!parent || !openMenu) return;

        const close = () => setOpenMenu(null);
        parent.addEventListener("scroll", close, { passive: true });
        return () => parent.removeEventListener("scroll", close);
    }, [scrollParentRef, openMenu]);

    const closeMenu = useCallback(() => setOpenMenu(null), []);

    const { drag, startDrag } = useRowDrag({
        listRef,
        rowCount: Math.min(reorderableCount ?? rows.length, rows.length),
        rowHeight: ROW_HEIGHT,
        onDrop: (from, to) => onReorder?.(from, to),
    });

    const handleDragStart = useCallback(
        (index: number, event: React.PointerEvent) => {
            // Not on a button (no drag starts there either): pressing More
            // options would close its menu, and the click would reopen it.
            if (!pressedControl(event)) setOpenMenu(null);
            startDrag(index, event);
        },
        [startDrag]
    );

    // Dropping into the gap on either side of the dragged row is a no-op, so
    // no indicator is shown there.
    const showDropIndicator =
        drag !== null && drag.slot !== drag.from && drag.slot !== drag.from + 1;

    // The "More options" button toggles; a right-click always (re)opens at the
    // cursor.
    const showMenu = useCallback(
        (row: TrackListRow, index: number, anchor: MenuAnchor) => {
            if (row.heading !== undefined) return;

            setOpenMenu(prev =>
                anchor instanceof HTMLElement && prev?.key === row.key
                    ? null
                    : { key: row.key, anchor, row, index }
            );
        },
        []
    );

    const handlePlay = useCallback(
        (index: number, isCurrent: boolean) => {
            if (isCurrent) actions.player.togglePlayback();
            else onPlay(index);
        },
        [actions, onPlay]
    );

    if (rows.length === 0) {
        return <div className="track-list__empty">{emptyMessage}</div>;
    }

    return (
        <div className={scrollParentRef ? "track-list track-list--in-page" : "track-list"}>
            <div className="track-list__header track-list__grid">
                <span className="track-list__number">#</span>
                <span>Title</span>
                <span className="track-list__album">Album</span>
                <span />
                <span className="track-list__duration">Time</span>
                <span />
            </div>

            <div
                ref={listRef}
                className="track-list__scroll"
                onScroll={openMenu ? closeMenu : undefined}
            >
                <div
                    className="track-list__viewport"
                    style={{ height: virtualizer.getTotalSize() }}
                >
                    {virtualizer.getVirtualItems().map(item => {
                        const row = rows[item.index];
                        const isCurrent =
                            row.track !== null && row.track.id === currentTrackId;

                        if (row.heading !== undefined) {
                            return (
                                <div
                                    key={item.key}
                                    className="track-list__heading"
                                    style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
                                    role="heading"
                                    aria-level={2}
                                >
                                    {row.heading}
                                </div>
                            );
                        }

                        const reorderable =
                            onReorder !== undefined &&
                            item.index < (reorderableCount ?? rows.length);

                        return (
                            <TrackListRowView
                                key={item.key}
                                row={row}
                                index={item.index}
                                top={item.start - scrollMargin}
                                isCurrent={isCurrent}
                                isPlaying={isCurrent && isPlaying}
                                isMenuOpen={openMenu?.key === row.key}
                                isDragging={drag?.from === item.index}
                                onPlay={handlePlay}
                                onShowMenu={showMenu}
                                onDragStart={reorderable ? handleDragStart : undefined}
                            />
                        );
                    })}

                    {showDropIndicator && (
                        <div
                            className="track-list__drop-indicator"
                            style={{ transform: `translateY(${drag.slot * ROW_HEIGHT}px)` }}
                        />
                    )}
                </div>
            </div>

            {openMenu && (
                <ContextMenu
                    anchor={openMenu.anchor}
                    items={[
                        ...(openMenu.row.track
                            ? [{ label: "Play", onSelect: () => onPlay(openMenu.index) }]
                            : []),
                        ...getMenuItems(openMenu.row),
                    ]}
                    onClose={closeMenu}
                />
            )}
        </div>
    );
}

interface TrackListRowViewProps {
    row: TrackListRow;
    index: number;
    top: number;
    isCurrent: boolean;
    isPlaying: boolean;
    isMenuOpen: boolean;
    isDragging: boolean;
    onPlay: (index: number, isCurrent: boolean) => void;
    /** Toggles the menu for a button anchor; opens it for a point. */
    onShowMenu: (row: TrackListRow, index: number, anchor: MenuAnchor) => void;
    onDragStart?: (index: number, event: React.PointerEvent) => void;
}

const TrackListRowView = memo(function TrackListRowView({
    row,
    index,
    top,
    isCurrent,
    isPlaying,
    isMenuOpen,
    isDragging,
    onPlay,
    onShowMenu,
    onDragStart,
}: TrackListRowViewProps) {
    const { track, deleted } = row;
    const unavailable = track === null;
    const notSavedHere = useUnplayableOffline(track);
    const title = track?.title ?? deleted?.title ?? "Unavailable song";

    let subtitle = track?.artist ?? "Unknown Artist";
    if (deleted) subtitle = deleted.artist ? `Deleted · ${deleted.artist}` : "Deleted";
    else if (unavailable) subtitle = "No longer in your music folder";
    else if (notSavedHere) subtitle = `Not saved on this device · ${subtitle}`;

    const album = track?.album ?? deleted?.album ?? "";
    const duration = track?.duration ?? deleted?.duration;

    return (
        <div
            className={[
                "track-list__row",
                "track-list__grid",
                isCurrent ? "track-list__row--current" : "",
                isMenuOpen ? "track-list__row--menu-open" : "",
                unavailable || notSavedHere ? "track-list__row--unavailable" : "",
                deleted ? "track-list__row--deleted" : "",
                onDragStart ? "track-list__row--reorderable" : "",
                isDragging ? "track-list__row--dragging" : "",
            ].join(" ")}
            style={{ transform: `translateY(${top}px)` }}
            onPointerDown={onDragStart ? event => onDragStart(index, event) : undefined}
            aria-current={isCurrent ? "true" : undefined}
            onContextMenu={event => {
                event.preventDefault();
                onShowMenu(row, index, pointFromEvent(event));
            }}
            onDoubleClick={() => {
                // Double-clicking the current row shouldn't pause or restart it.
                if (!unavailable && !isCurrent) onPlay(index, false);
            }}
        >
            <span className="track-list__number">
                {!deleted && <span className="track-list__index">{index + 1}</span>}
                {!unavailable && (
                    <button
                        className="track-list__play"
                        onClick={() => onPlay(index, isCurrent)}
                        onDoubleClick={event => event.stopPropagation()}
                        title={isPlaying ? `Pause ${title}` : `Play ${title}`}
                        aria-label={isPlaying ? `Pause ${title}` : `Play ${title}`}
                    >
                        {isPlaying ? <PauseIcon /> : <PlayIcon />}
                    </button>
                )}
            </span>

            <span className="track-list__title-cell">
                <CoverArt
                    trackUri={track?.uri}
                    width={40}
                    height={40}
                    className="track-list__artwork"
                />
                <span className="track-list__text">
                    <span className="track-list__title">{title}</span>
                    <span className="track-list__artist">{subtitle}</span>
                </span>
            </span>

            <span className="track-list__album">{album}</span>

            <span
                className="track-list__like"
                onDoubleClick={event => event.stopPropagation()}
            >
                {!unavailable && <LikeButton trackId={track.id} />}
                {deleted && <RestoreButton song={deleted} />}
            </span>

            <span className="track-list__duration">
                {duration ? formatDuration(duration) : ""}
            </span>

            <span
                className="track-list__more"
                onDoubleClick={event => event.stopPropagation()}
            >
                <button
                    className="track-list__more-button"
                    onClick={event => onShowMenu(row, index, event.currentTarget)}
                    title="More options"
                    aria-label={`More options for ${title}`}
                    aria-haspopup="menu"
                    aria-expanded={isMenuOpen}
                >
                    <MoreIcon />
                </button>
            </span>
        </div>
    );
});

/** Downloads a deleted song again, showing how far along that is. */
function RestoreButton({ song }: { song: DeletedSong }) {
    const status = useRestoreStatus(song.id);

    const job = status.kind === "active" ? status.job : null;

    if (status.kind === "idle" || job?.state === "failed" || job?.state === "needsChoice") {
        let label = `Download “${song.title}” again`;
        let onClick = (): void => void restoreDeletedSong(song);

        if (job?.state === "failed") {
            label = `Download failed: ${job.error ?? "unknown error"}. Retry`;
        } else if (job) {
            // Downloading again would just ask again; the choice is made there.
            label = "Choose a video on the Downloads page";
            onClick = () => navigate({ name: "downloads" });
        }

        return (
            <IconButton label={label} className="track-list__restore" onClick={onClick}>
                <DownloadIcon />
            </IconButton>
        );
    }

    const progress = job?.state === "downloading" ? job.progress : null;

    return (
        <span
            className="track-list__restore-progress"
            title={progress !== null ? `Downloading… ${Math.round(progress * 100)}%` : "Downloading…"}
        >
            {progress !== null ? (
                <ProgressRing value={progress} />
            ) : (
                <span className="track-list__spinner" aria-hidden="true" />
            )}
        </span>
    );
}
