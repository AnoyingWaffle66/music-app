import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PlaybackControllerDesktop } from "../../playback-controller";
import { mergeSettings } from "../../settings";
import { activeLineIndex, type LyricLine } from "../../lyrics/lrc";

/**
 * How far ahead of the playback position lines light up: position updates
 * come every 100 ms, and a line that lights up a touch early reads better
 * than one that lags.
 */
const LEAD_SECONDS = 0.15;
/** After the user scrolls, follow the song again after this long. */
const MANUAL_SCROLL_MS = 4000;

/**
 * The line being sung. Re-renders only when it changes, not on every
 * position tick (the same reason only `LivePlaybackProgress` reads position).
 */
function useActiveLine(controller: PlaybackControllerDesktop, lines: readonly LyricLine[]): number {
    const getSnapshot = useCallback(
        () => activeLineIndex(lines, controller.getSnapshot().position + LEAD_SECONDS),
        [controller, lines]
    );
    return useSyncExternalStore(controller.subscribe, getSnapshot);
}

interface LyricsLinesProps {
    controller: PlaybackControllerDesktop;
    lines: readonly LyricLine[];
}

/** Synced lyrics: the current line highlighted and kept centred; click a line to jump there. */
export function LyricsLines({ controller, lines }: LyricsLinesProps) {
    const active = useActiveLine(controller, lines);
    const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
    const [manualUntil, setManualUntil] = useState(0);
    const following = manualUntil === 0;

    // Resume following once the user has left the scrolling alone.
    useEffect(() => {
        if (following) return;
        const timer = setTimeout(() => setManualUntil(0), manualUntil - Date.now());
        return () => clearTimeout(timer);
    }, [following, manualUntil]);

    useEffect(() => {
        if (!following) return;
        lineRefs.current[Math.max(active, 0)]?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }, [active, following]);

    const scrolledByUser = () => setManualUntil(Date.now() + MANUAL_SCROLL_MS);

    const seek = (time: number) => {
        void controller.seek(time);
        mergeSettings({ positionSeconds: time });
        setManualUntil(0);
    };

    return (
        <div
            className="lyrics__scroller"
            onWheel={scrolledByUser}
            onTouchMove={scrolledByUser}
            onKeyDown={event => {
                if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) {
                    scrolledByUser();
                }
            }}
        >
            <ol className="lyrics__lines lyrics__lines--synced" aria-label="Lyrics">
                {lines.map((line, index) => (
                    <li key={index}>
                        <button
                            ref={element => {
                                lineRefs.current[index] = element;
                            }}
                            className={
                                "lyrics__line" +
                                (index === active ? " lyrics__line--active" : "") +
                                (index < active ? " lyrics__line--past" : "")
                            }
                            aria-current={index === active ? "true" : undefined}
                            onClick={() => seek(line.time)}
                        >
                            {line.text || "♪"}
                        </button>
                    </li>
                ))}
            </ol>
        </div>
    );
}
