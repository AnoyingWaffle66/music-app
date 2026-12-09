import { useEffect, useState } from "react";
import type { AudioEffectsSettings, Track } from "@music/shared-types";
import { call } from "../../modules/music-core";
import { useLibrary } from "../library/library-store";
import { settings, updateSettings, useSettings } from "../settings";
import { downloadingFile, songFilePlaces } from "./song-cache";

/**
 * Settings > Equalizer on the phone. The sound is shaped as it plays, in
 * crates/music-audio (through EqualizerAudioProcessor.kt), as on the desktop.
 * With volume normalization on, songs are measured once each: the library
 * in the background, the next songs first, and a song not measured yet just
 * before it plays.
 */

/** How often a dragged slider updates the sound. */
const SEND_INTERVAL_MS = 30;

/** At most this long a song waits to be measured (and downloaded) before it plays anyway. */
const MEASURE_WAIT_MS = 5000;

/** Waits for the library to settle (a scan adds songs in batches). */
const LIBRARY_DELAY_MS = 3000;

let lastSent = 0;
let pending: ReturnType<typeof setTimeout> | null = null;

function send(): void {
    lastSent = Date.now();
    pending = null;
    const audioEffects = settings().audioEffects;
    // Saved here too: not on every step of a drag.
    updateSettings({ audioEffects });
    void call("setAudioEffects", { settings: audioEffects }).catch(error =>
        console.warn("Couldn't apply the equalizer settings:", error),
    );
}

export function setAudioEffects(change: Partial<AudioEffectsSettings>): void {
    useSettings.setState({ audioEffects: { ...settings().audioEffects, ...change } });
    if (pending !== null) return;
    const wait = SEND_INTERVAL_MS - (Date.now() - lastSent);
    if (wait <= 0) send();
    else pending = setTimeout(send, wait);
}

function normalizing(): boolean {
    return settings().audioEffects.normalize;
}

function delay(ms: number): Promise<null> {
    return new Promise(resolve => setTimeout(() => resolve(null), ms));
}

/**
 * Just before `track` plays from `uri`: with normalization on, waits (up to
 * MEASURE_WAIT_MS) until it's measured, so it starts at its normalized
 * level. Returns what to play: its file, if it was going to play while it
 * downloads and the download finished meanwhile.
 */
export async function readyToPlay(track: Track, uri: string): Promise<string> {
    const deadline = Date.now() + MEASURE_WAIT_MS;
    let playing = uri;

    if (!uri.startsWith("file://")) {
        const file = downloadingFile(track);
        if (!file) return uri;
        // Measured once it's all here, even while it plays.
        void file.then(path => call("songFile", { uri, file: path })).catch(() => {});
        if (!normalizing()) return uri;
        const done = await Promise.race([file.catch(() => null), delay(MEASURE_WAIT_MS)]);
        if (!done) return uri;
        playing = done;
    }

    if (normalizing()) {
        const waitMs = Math.max(0, deadline - Date.now());
        await call("measureLoudness", { uri: playing, waitMs }).catch(() => false);
    }
    return playing;
}

/** Measures the songs that play next ahead of the rest of the library. */
export function measureSoon(tracks: Track[]): void {
    if (!normalizing() || tracks.length === 0) return;
    void call("analyzeSoon", { uris: tracks.flatMap(songFilePlaces) }).catch(() => {});
}

function measureLibrary(): void {
    if (!normalizing()) return;
    const uris = useLibrary.getState().tracks.flatMap(songFilePlaces);
    if (uris.length === 0) return;
    void call("analyzeLibrary", { uris }).catch(error => console.warn("Couldn't start measuring the library:", error));
}

/**
 * For the app's whole life: gives the player the saved settings, and
 * measures the library while normalization is on (again when it changes).
 */
export function startEqualizer(): () => void {
    void call("setAudioEffects", { settings: settings().audioEffects }).catch(error =>
        console.warn("Couldn't apply the equalizer settings:", error),
    );

    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            measureLibrary();
        }, LIBRARY_DELAY_MS);
    };
    soon();

    const stopLibrary = useLibrary.subscribe((state, previous) => {
        if (state.tracks !== previous.tracks) soon();
    });
    const stopSettings = useSettings.subscribe((state, previous) => {
        if (state.audioEffects.normalize && !previous.audioEffects.normalize) soon();
    });

    return () => {
        if (timer) clearTimeout(timer);
        stopLibrary();
        stopSettings();
    };
}

const BACKLOG_POLL_MS = 2000;

/** How many library songs are left to measure, while normalization is on. */
export function useLoudnessBacklog(normalize: boolean): number {
    const [backlog, setBacklog] = useState(0);

    useEffect(() => {
        if (!normalize) return;
        const poll = () =>
            void call<number>("loudnessBacklog")
                .then(setBacklog)
                .catch(() => {});
        poll();
        const timer = setInterval(poll, BACKLOG_POLL_MS);
        return () => clearInterval(timer);
    }, [normalize]);

    return normalize ? backlog : 0;
}
