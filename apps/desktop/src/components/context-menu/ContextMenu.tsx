import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EDITABLE_SELECTOR } from "../../native-behavior";
import "./ContextMenu.css";

export interface ContextMenuItem {
    label: string;
    onSelect: () => void;
    disabled?: boolean;
}

/** A point in viewport coordinates, used when opening at the cursor. */
export interface MenuPoint {
    x: number;
    y: number;
}

/**
 * An element (for "More options" buttons) or a cursor position (for
 * right-clicks).
 */
export type MenuAnchor = HTMLElement | MenuPoint;

const isElement = (anchor: MenuAnchor): anchor is HTMLElement =>
    anchor instanceof HTMLElement;

/** The cursor position of a right-click, to pass as a menu anchor. */
export const pointFromEvent = (event: React.MouseEvent): MenuPoint => ({
    x: event.clientX,
    y: event.clientY,
});

interface ContextMenuProps {
    anchor: MenuAnchor;
    items: ContextMenuItem[];
    onClose: () => void;
}

const VIEWPORT_MARGIN = 8;

/**
 * Dropdown rendered into document.body with fixed positioning so it is not
 * clipped by a scrolling list's overflow.
 *
 * Anchored to an element, it opens below it, right-aligned, flipping above when
 * there is not enough room. Anchored to a point, it opens down and to the right
 * of the cursor, flipping up or left near the viewport's edges.
 */
export function ContextMenu({ anchor, items, onClose }: ContextMenuProps) {
    const menuRef = useRef<HTMLDivElement>(null);
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

    useLayoutEffect(() => {
        const menu = menuRef.current;

        if (!menu) return;

        const menuRect = menu.getBoundingClientRect();
        const maxTop = window.innerHeight - menuRect.height - VIEWPORT_MARGIN;
        const maxLeft = window.innerWidth - menuRect.width - VIEWPORT_MARGIN;

        if (!isElement(anchor)) {
            const top = anchor.y > maxTop ? anchor.y - menuRect.height : anchor.y;
            const left = anchor.x > maxLeft ? anchor.x - menuRect.width : anchor.x;

            setPosition({
                top: Math.min(Math.max(VIEWPORT_MARGIN, top), maxTop),
                left: Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft),
            });

            return;
        }

        const anchorRect = anchor.getBoundingClientRect();

        let top = anchorRect.bottom + 4;

        if (top + menuRect.height > window.innerHeight - VIEWPORT_MARGIN) {
            top = Math.max(VIEWPORT_MARGIN, anchorRect.top - menuRect.height - 4);
        }

        // Right-align with the anchor, clamped inside the viewport.
        const left = Math.min(
            Math.max(VIEWPORT_MARGIN, anchorRect.right - menuRect.width),
            maxLeft
        );

        setPosition({ top, left });
    }, [anchor]);

    // Focus the first enabled item once positioned, for keyboard users.
    useEffect(() => {
        if (!position) return;

        menuRef.current
            ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
            ?.focus();
    }, [position !== null]);

    useEffect(() => {
        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target as Node;

            if (menuRef.current?.contains(target)) return;

            // Clicks on an anchor button are handled by its own toggle. A
            // right-click elsewhere closes this menu before its own opens.
            if (isElement(anchor) && anchor.contains(target) && event.button === 0) {
                return;
            }

            onClose();
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                if (isElement(anchor)) anchor.focus();
            }
        };

        const handleViewportChange = () => onClose();

        document.addEventListener("pointerdown", handlePointerDown);
        document.addEventListener("keydown", handleKeyDown);
        window.addEventListener("resize", handleViewportChange);
        window.addEventListener("blur", handleViewportChange);

        return () => {
            document.removeEventListener("pointerdown", handlePointerDown);
            document.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("resize", handleViewportChange);
            window.removeEventListener("blur", handleViewportChange);
        };
    }, [anchor, onClose]);

    return createPortal(
        <div
            ref={menuRef}
            className="context-menu"
            role="menu"
            style={{
                top: position?.top ?? 0,
                left: position?.left ?? 0,
                // Hidden until measured to avoid a flash at (0, 0).
                visibility: position ? "visible" : "hidden",
            }}
        >
            {items.map(item => (
                <button
                    key={item.label}
                    className="context-menu__item"
                    role="menuitem"
                    disabled={item.disabled}
                    onClick={() => {
                        onClose();
                        item.onSelect();
                    }}
                >
                    {item.label}
                </button>
            ))}
        </div>,
        document.body
    );
}

/**
 * State for a component that shows one menu, opened from a "More options"
 * button or by right-clicking.
 */
export function useMenuAnchor() {
    const [anchor, setAnchor] = useState<MenuAnchor | null>(null);

    /**
     * onContextMenu handler. Skipped when a nested element already opened its
     * own menu for this click, so inner menus take precedence over outer ones,
     * and on text fields, which keep the native cut / copy / paste menu.
     */
    const openAtCursor = useCallback((event: React.MouseEvent) => {
        if (event.defaultPrevented) return;
        if ((event.target as Element).closest(EDITABLE_SELECTOR)) return;

        event.preventDefault();
        setAnchor(pointFromEvent(event));
    }, []);

    const toggleFrom = useCallback((element: HTMLElement) => {
        setAnchor(current => (current ? null : element));
    }, []);

    const close = useCallback(() => setAnchor(null), []);

    return { anchor, openAtCursor, toggleFrom, close };
}
