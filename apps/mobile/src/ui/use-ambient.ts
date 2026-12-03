import { useCallback, useEffect, useState } from "react";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useSettings } from "../settings";

const TAG = "player";

/**
 * The player's ambient mode: while a song plays, the screen stays on (if
 * chosen) and the controls fade after the chosen time without a touch,
 * leaving the artwork, title and progress. `wake` (on any touch) brings
 * them back and starts the countdown again.
 */
export function useAmbient(playing: boolean): { ambient: boolean; wake: () => void } {
    const keepAwake = useSettings(state => state.playerKeepAwake);
    const seconds = useSettings(state => state.ambientAfterSeconds);
    const enabled = playing && seconds > 0;
    /** Counts touches: each one starts a new countdown. */
    const [touches, setTouches] = useState(0);
    /** The countdown that ran out, if any. */
    const [faded, setFaded] = useState<string | null>(null);
    // Pausing, a new setting or a touch makes a new countdown, which isn't the faded one.
    const countdown = enabled ? `${seconds}:${touches}` : null;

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

    const wake = useCallback(() => setTouches(count => count + 1), []);
    return { ambient: countdown !== null && faded === countdown, wake };
}
