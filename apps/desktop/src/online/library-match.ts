import type { OnlineTrack, Track } from "@music/shared-types";

/**
 * Finds the library track an online result refers to, so the UI can show
 * "In library" instead of offering a duplicate download.
 *
 * 1. MusicBrainz recording id (files we downloaded from MusicBrainz results,
 *    or tagged by Picard). Deezer results skip this step.
 * 2. ISRC. Explicit and clean versions have different ISRCs.
 * 3. Fuzzy: same title (ignoring "(feat. …)"-style suffixes), artist
 *    contained in the file's artist, duration within 3 s. Only for files
 *    without a recording id: those are already identified exactly, and
 *    fuzzy-matching them would mark the clean version "in library" when
 *    only the explicit one is.
 */
export function findInLibrary(online: OnlineTrack, tracks: Track[]): Track | null {
    return findMatchInLibrary(
        {
            // Results saved before Deezer existed have no source: MusicBrainz.
            recordingId: online.source === "deezer" ? null : online.recordingId,
            isrc: online.isrc,
            title: online.title,
            artist: online.artists[0]?.name ?? online.artistCredit,
            lengthMs: online.lengthMs,
        },
        tracks
    );
}

/** What's known about a song from any source (Deezer, MusicBrainz, Spotify). */
export interface MatchInput {
    recordingId: string | null;
    isrc: string | null;
    title: string;
    /** The primary artist. */
    artist: string;
    lengthMs: number | null;
}

export function findMatchInLibrary(input: MatchInput, tracks: Track[]): Track | null {
    const index = matchIndex(tracks);

    const exact =
        (input.recordingId ? index.byRecordingId.get(input.recordingId) : undefined) ??
        (input.isrc ? index.byIsrc.get(input.isrc.toUpperCase()) : undefined);

    if (exact) return exact;

    const artist = normalize(input.artist);
    const lengthSeconds = input.lengthMs !== null ? input.lengthMs / 1000 : null;

    const candidates = index.byTitle.get(titleKey(input.title)) ?? [];

    return (
        candidates.find(track => {
            if (!artist || !normalize(track.artist ?? "").includes(artist)) return false;
            if (lengthSeconds === null || !track.duration) return true;
            return Math.abs(track.duration - lengthSeconds) <= 3;
        }) ?? null
    );
}

interface MatchIndex {
    byRecordingId: Map<string, Track>;
    byIsrc: Map<string, Track>;
    /** Only tracks without a recording id. */
    byTitle: Map<string, Track[]>;
}

// Built once per library array; the store replaces the array on every change.
const indexes = new WeakMap<Track[], MatchIndex>();

function matchIndex(tracks: Track[]): MatchIndex {
    let index = indexes.get(tracks);

    if (!index) {
        index = { byRecordingId: new Map(), byIsrc: new Map(), byTitle: new Map() };

        for (const track of tracks) {
            if (track.musicbrainzRecordingId) {
                index.byRecordingId.set(track.musicbrainzRecordingId, track);
            }
            if (track.isrc) {
                index.byIsrc.set(track.isrc.toUpperCase(), track);
            }
            if (!track.musicbrainzRecordingId) {
                const key = titleKey(track.title);
                const list = index.byTitle.get(key);
                if (list) list.push(track);
                else index.byTitle.set(key, [track]);
            }
        }

        indexes.set(tracks, index);
    }

    return index;
}

/** Lowercase, accents stripped, punctuation collapsed. Mirrors text.rs. */
export function normalize(text: string): string {
    return text
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

/** Drops bracketed parts, so "Get Lucky (feat. Pharrell Williams)" and
 *  "Get Lucky [Radio Edit]" share a key with "Get Lucky". */
function titleKey(title: string): string {
    return normalize(title.replace(/[([][^)\]]*[)\]]/g, " ")) || normalize(title);
}
