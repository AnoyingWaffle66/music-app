import { useCallback, useEffect, useRef, type RefObject } from "react";

/**
 * Adds `scrollingClass` to the element while it scrolls and removes it
 * `hideDelayMs` after scrolling stops. Call the returned function from the
 * element's `onScroll`.
 *
 * The class is toggled on the DOM node directly; keeping it in state would
 * re-render the component when scrolling starts and stops.
 */
export function useAutoHideScrollbar(
    ref: RefObject<HTMLElement | null>,
    scrollingClass: string,
    hideDelayMs: number
): () => void {
    const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (timeout.current) clearTimeout(timeout.current);
        };
    }, []);

    return useCallback(() => {
        const element = ref.current;

        element?.classList.add(scrollingClass);

        if (timeout.current) clearTimeout(timeout.current);

        timeout.current = setTimeout(() => {
            element?.classList.remove(scrollingClass);
            timeout.current = null;
        }, hideDelayMs);
    }, [ref, scrollingClass, hideDelayMs]);
}
