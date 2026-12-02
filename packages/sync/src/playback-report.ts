import type { ApiClient, PlaybackReport } from "@music/api-client";

/**
 * Sharing this device's playback with the server: reports what it plays
 * (so other devices can follow it and take it over) and records listens.
 */

/** Waits for a burst of changes (skipping songs, seeking) to settle. */
const REPORT_DELAY_MS = 800;
/** Reports this often while playing, so others see the position move. */
const HEARTBEAT_MS = 30_000;
/** A listen counts after this long, or half the song if it's shorter. */
const LISTEN_SECONDS = 30;
/** Position jumps bigger than this are seeks, not listening. */
const MAX_TICK_SECONDS = 2;

/** What the reporter needs from a player. */
export interface SyncedPlayer {
    /** Calls `listener` on every change (including position ticks); returns an unsubscribe. */
    subscribe(listener: () => void): () => void;
    /** The state to report now (with the whole queue: only called when sending). */
    report(): PlaybackReport;
    /** The current song and position: called on every change, so cheap. */
    status(): { trackId: string | null; playing: boolean; position: number; duration: number };
    /** Changes whenever the queue does. */
    queueVersion(): number;
}

export interface PlaybackReporterOptions {
    /** Whether a server is set up. */
    enabled: () => boolean;
    client: () => Promise<ApiClient>;
}

/** Starts reporting `player`; returns a stop function. */
export function reportPlayback(player: SyncedPlayer, options: PlaybackReporterOptions): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastKey = "";
    let lastSent = 0;
    let lastPosition = 0;

    // Listening to the current song: how long, and whether it's counted.
    let listenTrack: string | null = null;
    let listened = 0;
    let counted = false;

    const send = () => {
        timer = null;
        if (!options.enabled()) return;

        lastSent = Date.now();
        const state = player.report();

        void options
            .client()
            .then(client => client.reportPlayback(state))
            .catch(() => {
                // Offline: the next change or heartbeat tries again.
            });
    };

    const countListening = (trackId: string | null, playing: boolean, position: number, duration: number) => {
        if (trackId !== listenTrack) {
            listenTrack = trackId;
            listened = 0;
            counted = false;
        } else if (playing) {
            const tick = position - lastPosition;
            if (tick > 0 && tick <= MAX_TICK_SECONDS) listened += tick;
        }

        lastPosition = position;

        const needed = duration > 0 ? Math.min(LISTEN_SECONDS, duration / 2) : LISTEN_SECONDS;

        if (!counted && trackId && listened >= needed && options.enabled()) {
            counted = true;
            void options
                .client()
                .then(client => client.recordPlay(trackId))
                .catch(() => {
                    counted = false;
                });
        }
    };

    const unsubscribe = player.subscribe(() => {
        const state = player.status();
        const jumped = Math.abs(state.position - lastPosition) > MAX_TICK_SECONDS;

        countListening(state.trackId, state.playing, state.position, state.duration);

        // What others should hear about right away; plain progress isn't.
        const key = `${state.trackId}|${state.playing}|${player.queueVersion()}`;
        const due = key !== lastKey || jumped || (state.playing && Date.now() - lastSent > HEARTBEAT_MS);
        lastKey = key;

        if (due && !timer) timer = setTimeout(send, REPORT_DELAY_MS);
    });

    return () => {
        unsubscribe();
        if (timer) clearTimeout(timer);
    };
}

/** Where a reported song is now: it keeps moving while playing. */
export function livePosition(state: PlaybackReport, now = Date.now()): number {
    const position = state.playing ? state.position + (now - state.positionAt) / 1000 : state.position;
    return state.duration > 0 ? Math.min(position, state.duration) : position;
}
