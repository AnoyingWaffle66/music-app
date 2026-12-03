import { useRef, useSyncExternalStore } from "react";
import { player, type PlayerSnapshot } from "./controller";

/** The player's state, re-rendering on every change (position ticks included). */
export function usePlayer(): PlayerSnapshot {
    return useSyncExternalStore(player.subscribe, player.getSnapshot);
}

/**
 * Part of the player's state, re-rendering only when that part changes.
 * The player emits on every position tick (twice a second while playing),
 * so screens should pick what they show rather than take the whole snapshot.
 */
export function usePlayerSelector<T>(select: (snapshot: PlayerSnapshot) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
    const cache = useRef<{ snapshot: PlayerSnapshot; value: T } | null>(null);

    const getSelected = (): T => {
        const snapshot = player.getSnapshot();
        const cached = cache.current;
        if (cached?.snapshot === snapshot) return cached.value;
        const value = select(snapshot);
        if (cached && isEqual(cached.value, value)) {
            cached.snapshot = snapshot;
            return cached.value;
        }
        cache.current = { snapshot, value };
        return value;
    };

    return useSyncExternalStore(player.subscribe, getSelected);
}

/** Equal when every own field is (`Object.is`). */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
    const keys = Object.keys(a) as (keyof T)[];
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every(key => Object.is(a[key], b[key]));
}
