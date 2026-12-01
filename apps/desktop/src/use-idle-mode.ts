import { useEffect, useState } from "react";

import { PlaybackState } from "./enums/PlaybackState";
import type { PlaybackControllerDesktop, PlaybackSnapshot } from "./playback-controller";
import { isPlaybackKey } from "./shortcuts";
import {
    useDialogStore,
    useIdleModeStore,
    useIdleSettingStore,
    useNavigationStore,
} from "./stores/ui-store";
import { usePlaybackSelector } from "./use-playback";

const selectPlayback = (snapshot: PlaybackSnapshot) => ({
    playing: snapshot.state === PlaybackState.PLAYING,
    stopped: snapshot.state === PlaybackState.STOPPED,
});

/**
 * True once the user has left the mouse and keyboard alone for the configured
 * delay while a song plays on the Player or Visualizer page. Mouse input and
 * most key presses end it right away; media keys and playback shortcuts
 * don't, and pausing keeps it (the countdown to enter it only runs while
 * playing).
 */
export function useIdleMode(controller: PlaybackControllerDesktop): boolean {
    const onIdlePage = useNavigationStore(
        state => state.page.name === "player" || state.page.name === "visualizer"
    );
    const dialogOpen = useDialogStore(state => state.dialog !== null);
    const idleEnabled = useIdleSettingStore(state => state.idleHideEnabled);
    const delaySeconds = useIdleSettingStore(state => state.idleHideSeconds);
    const { playing, stopped } = usePlaybackSelector(controller, selectPlayback);

    const enabled = onIdlePage && !stopped && !dialogOpen && idleEnabled;
    const [idle, setIdle] = useState(false);

    useEffect(() => {
        if (!enabled) {
            setIdle(false);
            return;
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        let lastX: number | null = null;
        let lastY: number | null = null;

        const startCountdown = () => {
            clearTimeout(timer);
            if (playing) timer = setTimeout(() => setIdle(true), delaySeconds * 1000);
        };

        const restart = () => {
            setIdle(false);
            startCountdown();
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (!isPlaybackKey(event)) restart();
        };

        // Chromium fires a mousemove when the layout shifts under a still
        // cursor (e.g. while the bars slide away); only real movement counts.
        const handleMouseMove = (event: MouseEvent) => {
            if (event.screenX === lastX && event.screenY === lastY) return;

            lastX = event.screenX;
            lastY = event.screenY;
            restart();
        };

        // Play/pause re-runs this effect; that alone mustn't end idle mode.
        startCountdown();
        window.addEventListener("mousemove", handleMouseMove);
        window.addEventListener("mousedown", restart);
        window.addEventListener("wheel", restart, { passive: true });
        window.addEventListener("keydown", handleKeyDown);

        return () => {
            clearTimeout(timer);
            window.removeEventListener("mousemove", handleMouseMove);
            window.removeEventListener("mousedown", restart);
            window.removeEventListener("wheel", restart);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [enabled, playing, delaySeconds]);

    const active = enabled && idle;

    // Shared so the Player page can restyle its card while idle.
    useEffect(() => useIdleModeStore.setState({ active }), [active]);

    return active;
}
