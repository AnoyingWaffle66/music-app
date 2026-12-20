import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** `slot` is the gap the row would drop into: 0 = before the first row. */
export interface RowDrag {
    from: number;
    slot: number;
}

interface RowDragOptions {
    listRef: RefObject<HTMLElement | null>;
    rowCount: number;
    rowHeight: number;
    /** `to` is the row's index after the move. Only called when it moves. */
    onDrop: (from: number, to: number) => void;
    /**
     * For lists whose rows differ in height or that have sections: the slot
     * at `y` (from the top of the list's content) for a drag of row `from`.
     * Replaces the fixed-height computation.
     */
    slotAt?: (y: number, from: number) => number;
    /**
     * With `slotAt`: called on every drop with the slot itself (even where
     * it was), instead of `onDrop`.
     */
    onDropSlot?: (from: number, slot: number) => void;
}

// Movement before a press becomes a drag, so clicks and double-clicks still work.
const DRAG_THRESHOLD_PX = 5;
// Distance from the list's top/bottom edge where auto-scrolling kicks in.
const AUTOSCROLL_EDGE_PX = 48;
const AUTOSCROLL_MAX_SPEED_PX = 14;

/** Whether a press landed on a control in a row, where it never starts a drag. */
export function pressedControl(event: React.PointerEvent): boolean {
    return (event.target as HTMLElement).closest("button, input, a") !== null;
}

/**
 * Pointer-driven row reordering for a fixed-row-height scrolling list.
 * Pointer events rather than HTML5 drag-and-drop, because Tauri's native
 * file-drop handling can swallow HTML5 drag events.
 *
 * Escape cancels a drag; holding the pointer near the list's edges scrolls.
 */
export function useRowDrag({ listRef, rowCount, rowHeight, onDrop, slotAt, onDropSlot }: RowDragOptions) {
    const [drag, setDrag] = useState<RowDrag | null>(null);
    const cleanupRef = useRef<(() => void) | null>(null);

    // Read inside window listeners, which outlive the render that added them.
    const latest = useRef({ rowCount, rowHeight, onDrop, slotAt, onDropSlot });
    latest.current = { rowCount, rowHeight, onDrop, slotAt, onDropSlot };

    useEffect(() => () => cleanupRef.current?.(), []);

    const startDrag = useCallback(
        (from: number, event: React.PointerEvent) => {
            if (event.button !== 0) return;
            if (pressedControl(event)) return;

            cleanupRef.current?.();

            const startY = event.clientY;
            let pointerY = startY;
            let active = false;
            let slot = from;
            let frame = 0;

            const computeSlot = () => {
                const list = listRef.current;

                if (!list) return slot;

                const rect = list.getBoundingClientRect();
                const y = pointerY - rect.top + list.scrollTop;
                const { rowCount, rowHeight, slotAt } = latest.current;

                if (slotAt) return slotAt(y, from);

                return Math.min(Math.max(Math.round(y / rowHeight), 0), rowCount);
            };

            const updateSlot = () => {
                const next = computeSlot();

                if (next !== slot) {
                    slot = next;
                    setDrag({ from, slot });
                }
            };

            const autoScroll = () => {
                const list = listRef.current;

                if (list) {
                    const rect = list.getBoundingClientRect();
                    const fromTop = pointerY - rect.top;
                    const fromBottom = rect.bottom - pointerY;
                    const speed = (distance: number) =>
                        Math.ceil(
                            AUTOSCROLL_MAX_SPEED_PX *
                                (1 - Math.max(distance, 0) / AUTOSCROLL_EDGE_PX)
                        );

                    if (fromTop < AUTOSCROLL_EDGE_PX) {
                        list.scrollTop -= speed(fromTop);
                        updateSlot();
                    } else if (fromBottom < AUTOSCROLL_EDGE_PX) {
                        list.scrollTop += speed(fromBottom);
                        updateSlot();
                    }
                }

                frame = requestAnimationFrame(autoScroll);
            };

            const handleMove = (moveEvent: PointerEvent) => {
                pointerY = moveEvent.clientY;

                if (!active) {
                    if (Math.abs(pointerY - startY) < DRAG_THRESHOLD_PX) return;

                    active = true;
                    slot = computeSlot();
                    setDrag({ from, slot });
                    document.body.classList.add("is-dragging-row");
                    frame = requestAnimationFrame(autoScroll);
                    return;
                }

                updateSlot();
            };

            const finish = (commit: boolean) => {
                cleanup();

                if (!active) return;

                setDrag(null);

                const { onDropSlot } = latest.current;

                if (onDropSlot) {
                    if (commit) onDropSlot(from, slot);
                    return;
                }

                const to = slot > from ? slot - 1 : slot;

                if (commit && to !== from) latest.current.onDrop(from, to);
            };

            const handleUp = () => finish(true);
            const handleCancel = () => finish(false);
            const handleKeyDown = (keyEvent: KeyboardEvent) => {
                if (keyEvent.key === "Escape") {
                    keyEvent.preventDefault();
                    finish(false);
                }
            };

            const cleanup = () => {
                cancelAnimationFrame(frame);
                document.body.classList.remove("is-dragging-row");
                window.removeEventListener("pointermove", handleMove);
                window.removeEventListener("pointerup", handleUp);
                window.removeEventListener("pointercancel", handleCancel);
                window.removeEventListener("keydown", handleKeyDown);
                cleanupRef.current = null;
            };

            window.addEventListener("pointermove", handleMove);
            window.addEventListener("pointerup", handleUp);
            window.addEventListener("pointercancel", handleCancel);
            window.addEventListener("keydown", handleKeyDown);
            cleanupRef.current = cleanup;
        },
        [listRef]
    );

    return { drag, startDrag };
}
