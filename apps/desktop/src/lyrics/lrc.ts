/** One timed line of synced lyrics. `time` is in seconds. */
export interface LyricLine {
    time: number;
    text: string;
}

export type ParsedLyrics =
    | { synced: true; lines: LyricLine[] }
    | { synced: false; lines: string[] };

// [mm:ss], [mm:ss.x], [mm:ss.xx], [mm:ss.xxx], also with ":" before the fraction.
const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LEADING_STAMPS = /^(?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/;
const OFFSET = /^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$/i;
// [ar:Artist], [ti:Title], [length:03:20], … (ID tags, not lyrics).
const ID_TAG = /^\s*\[[a-z#]+:[^\]]*\]\s*$/i;
// Word-level timing from "enhanced" LRC: <mm:ss.xx>.
const WORD_STAMP = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

function seconds(minutes: string, secs: string, fraction: string | undefined): number {
    const fractionSeconds = fraction ? Number(fraction) / 10 ** fraction.length : 0;
    return Number(minutes) * 60 + Number(secs) + fractionSeconds;
}

/**
 * Parses an `.lrc` file. With any timestamps it's synced: one entry per
 * stamp (a line can carry several), sorted by time, shifted by `[offset:]`.
 * Without, it's plain text, shown as is.
 */
export function parseLrc(text: string): ParsedLyrics {
    const rows = text.replace(/^﻿/, "").split(/\r?\n/);
    const timed: LyricLine[] = [];
    let offsetSeconds = 0;

    for (const row of rows) {
        const offset = OFFSET.exec(row);
        if (offset) {
            // Positive offsets make lyrics appear sooner.
            offsetSeconds = Number(offset[1]) / 1000;
            continue;
        }

        const leading = LEADING_STAMPS.exec(row);
        if (!leading) continue;

        const lyric = row.slice(leading[0].length).replace(WORD_STAMP, "").trim();
        for (const stamp of leading[0].matchAll(STAMP)) {
            timed.push({ time: seconds(stamp[1], stamp[2], stamp[3]), text: lyric });
        }
    }

    if (timed.length === 0) {
        const lines = rows.filter(row => !ID_TAG.test(row)).map(row => row.trimEnd());
        // Drop blank lines at either end.
        while (lines.length > 0 && lines[0].trim() === "") lines.shift();
        while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
        return { synced: false, lines };
    }

    const lines = timed
        .map(line => ({ time: Math.max(0, line.time - offsetSeconds), text: line.text }))
        // Stable sort keeps same-time lines in file order.
        .sort((a, b) => a.time - b.time);

    return { synced: true, lines };
}

/** The line being sung at `position` (seconds): the last that has started, or -1 before the first. */
export function activeLineIndex(lines: readonly LyricLine[], position: number): number {
    let low = 0;
    let high = lines.length - 1;
    let found = -1;

    while (low <= high) {
        const middle = (low + high) >> 1;
        if (lines[middle].time <= position) {
            found = middle;
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }

    return found;
}
