import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * A function that never changes identity but always calls the latest `fn`:
 * for handlers passed to memoized list rows, so the rows don't re-render
 * just because the screen did.
 */
export function useLatestCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    const ref = useRef(fn);
    useLayoutEffect(() => {
        ref.current = fn;
    });
    return useCallback((...args: A) => ref.current(...args), []);
}
