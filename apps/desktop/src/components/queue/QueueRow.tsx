import { memo } from "react";
import { pointFromEvent, type MenuAnchor } from "../context-menu/ContextMenu";
import { CoverArt } from "../cover-art/CoverArt";
import { AddToQueueIcon, MoreIcon, PauseIcon, PlayIcon } from "../icons/icons";
import type { QueueActions, QueueRowData } from "./types";

interface QueueRowProps {
    row: QueueRowData;
    number: number;
    // Only meaningful for the current row; other rows always receive false so
    // play/pause changes don't re-render them.
    isPlaying: boolean;
    isMenuOpen: boolean;
    actions: QueueActions;
    /** Toggles the menu for a button anchor; opens it for a point. */
    onShowMenu: (row: QueueRowData, anchor: MenuAnchor) => void;
    /** The row's index in the list, for dragging. */
    index: number;
    isDragging: boolean;
    /** Set for rows that can be dragged to another place in the queue. */
    onDragStart?: (index: number, event: React.PointerEvent) => void;
}

export const QueueRow = memo(function QueueRow({
    row,
    number,
    isPlaying,
    isMenuOpen,
    actions,
    onShowMenu,
    index,
    isDragging,
    onDragStart,
}: QueueRowProps) {
    const { track } = row;
    const isCurrent = row.kind === "current";

    const play = () => {
        switch (row.kind) {
            case "current":
                actions.togglePlayback();
                break;
            case "priority":
                actions.playPriority(row.entryId);
                break;
            case "main":
                actions.playMain(row.index);
                break;
        }
    };

    const playLabel = isCurrent
        ? isPlaying ? `Pause ${track.title}` : `Play ${track.title}`
        : `Play ${track.title}`;

    return (
        <div
            className={[
                "queue__item",
                isCurrent ? "queue__item--active" : "",
                isMenuOpen ? "queue__item--menu-open" : "",
                onDragStart ? "queue__item--draggable" : "",
                isDragging ? "queue__item--dragging" : "",
            ].join(" ")}
            aria-current={isCurrent ? "true" : undefined}
            onPointerDown={onDragStart ? event => onDragStart(index, event) : undefined}
            onContextMenu={event => {
                event.preventDefault();
                onShowMenu(row, pointFromEvent(event));
            }}
            onDoubleClick={() => {
                // Double-clicking the current row is a no-op so an accidental
                // double-click doesn't pause or restart the song.
                if (!isCurrent) play();
            }}
        >
            <span className="queue__number">{number}</span>

            <CoverArt
                trackUri={track.uri}
                width={48}
                height={48}
                className="queue__artwork"
            />

            <div className="queue__info">
                <span className="queue__title">{track.title}</span>
                {track.artist && (
                    <span className="queue__artist">{track.artist}</span>
                )}
            </div>

            {isCurrent && <span className="queue__playing">Playing</span>}

            <div
                className="queue__actions"
                // Rapid clicks on action buttons must not also trigger the
                // row's double-click handler.
                onDoubleClick={event => event.stopPropagation()}
            >
                <button
                    className="queue__action"
                    onClick={play}
                    title={playLabel}
                    aria-label={playLabel}
                >
                    {isCurrent && isPlaying ? <PauseIcon /> : <PlayIcon />}
                </button>

                <button
                    className="queue__action"
                    onClick={() => actions.addToQueue(track)}
                    title="Add to queue"
                    aria-label={`Add ${track.title} to queue`}
                >
                    <AddToQueueIcon />
                </button>

                <button
                    className="queue__action"
                    onClick={event => onShowMenu(row, event.currentTarget)}
                    title="More options"
                    aria-label={`More options for ${track.title}`}
                    aria-haspopup="menu"
                    aria-expanded={isMenuOpen}
                >
                    <MoreIcon className="queue__more-icon" />
                </button>
            </div>
        </div>
    );
});
