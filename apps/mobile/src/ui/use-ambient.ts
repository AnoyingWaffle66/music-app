import { useCallback, useEffect, useState } from "react";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useSettings } from "../settings";

const TAG = "player";

export interface Ambient {
    ambient: boolean;
    /** A finger went down: nothing changes until it lifts, so a swipe ends where it began. */
    hold: () => void;
    /** The last finger lifted: the controls come back and the countdown starts again. */
    release: () => void;
}

/**
 * The player's ambient mode: while a song plays, the screen stays on (if
 * chosen) and the controls fade after the chosen time without a touch,
 * leaving the artwork, title and progress.
 */
export function useAmbient(playing: boolean): Ambient {
    const keepAwake = useSettings(state => state.playerKeepAwake);
    const seconds = useSettings(state => state.ambientAfterSeconds);
    const enabled = playing && seconds > 0;
    /** Counts touches: each one starts a new countdown. */
    const [touches, setTouches] = useState(0);
    /** The countdown that ran out, if any. */
    const [faded, setFaded] = useState<string | null>(null);
    /** While a finger is down: whether it went down in ambient mode (kept until it lifts). */
    const [held, setHeld] = useState<boolean | null>(null);
    // Pausing, a new setting or a touch makes a new countdown, which isn't the faded one.
    const countdown = enabled && held === null ? `${seconds}:${touches}` : null;
    const ambient = enabled && (held ?? (countdown !== null && faded === countdown));

    useEffect(() => {
        if (!countdown) return;
        const timer = setTimeout(() => setFaded(countdown), seconds * 1000);
        return () => clearTimeout(timer);
    }, [countdown, seconds]);

    useEffect(() => {
        if (!keepAwake || !playing) return;
        void activateKeepAwakeAsync(TAG);
        return () => void deactivateKeepAwake(TAG);
    }, [keepAwake, playing]);

    const hold = useCallback(() => setHeld(before => before ?? ambient), [ambient]);
    const release = useCallback(() => {
        setHeld(null);
        setTouches(count => count + 1);
    }, []);
    return { ambient, hold, release };
}
