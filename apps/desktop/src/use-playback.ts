import { useCallback, useRef, useSyncExternalStore } from "react";
import type {
    PlaybackControllerDesktop,
    PlaybackSnapshot,
} from "./playback-controller";

function shallowEqual<T extends object>(a: T, b: T): boolean {
    const keys = Object.keys(a) as (keyof T)[];

    return (
        keys.length === Object.keys(b).length &&
        keys.every(key => Object.is(a[key], b[key]))
    );
}

/**
 * Subscribes to a slice of the playback snapshot. The component only
 * re-renders when a selected field changes, so e.g. 100 ms position ticks
 * don't re-render components that never read `position`.
 *
 * `select` should be a stable (module-level) function.
 */
export function usePlaybackSelector<T extends object>(
    controller: PlaybackControllerDesktop,
    select: (snapshot: PlaybackSnapshot) => T
): T {
    const cache = useRef<T | null>(null);

    const getSnapshot = useCallback(() => {
        const next = select(controller.getSnapshot());
        const previous = cache.current;

        if (previous && shallowEqual(previous, next)) {
            return previous;
        }

        cache.current = next;
        return next;
    }, [controller, select]);

    return useSyncExternalStore(controller.subscribe, getSnapshot);
}
