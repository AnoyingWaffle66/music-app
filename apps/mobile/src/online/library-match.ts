import type { OnlineTrack, Track } from "@music/shared-types";

/**
 * Finds the library song an online result refers to, so a result can show
 * "In library" instead of offering a duplicate download. The same rules as
 * the desktop's `apps/desktop/src/online/library-match.ts`:
 *
 * 1. MusicBrainz recording id (Deezer results skip this step).
 * 2. ISRC (explicit and clean versions have different ones).
 * 3. Fuzzy, only for songs without a recording id: same title (ignoring
 *    bracketed parts), artist contained in the song's artist, duration
 *    within 3 s.
 */
export function findInLibrary(online: OnlineTrack, tracks: Track[]): Track | null {
    const index = matchIndex(tracks);
    const recordingId = online.source === "deezer" ? null : online.recordingId;

    const exact =
        (recordingId ? index.byRecordingId.get(recordingId) : undefined) ??
        (online.isrc ? index.byIsrc.get(online.isrc.toUpperCase()) : undefined);
    if (exact) return exact;

    const artist = normalize(online.artists[0]?.name ?? online.artistCredit);
    const lengthSeconds = online.lengthMs !== null ? online.lengthMs / 1000 : null;
    const candidates = index.byTitle.get(titleKey(online.title)) ?? [];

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
    /** Only songs without a recording id. */
    byTitle: Map<string, Track[]>;
}

// Built once per library array: the store replaces the array on every change.
const indexes = new WeakMap<Track[], MatchIndex>();

function matchIndex(tracks: Track[]): MatchIndex {
    let index = indexes.get(tracks);
    if (index) return index;

    index = { byRecordingId: new Map(), byIsrc: new Map(), byTitle: new Map() };
    for (const track of tracks) {
        if (track.musicbrainzRecordingId) index.byRecordingId.set(track.musicbrainzRecordingId, track);
        if (track.isrc) index.byIsrc.set(track.isrc.toUpperCase(), track);
        if (!track.musicbrainzRecordingId) {
            const key = titleKey(track.title);
            const list = index.byTitle.get(key);
            if (list) list.push(track);
            else index.byTitle.set(key, [track]);
        }
    }
    indexes.set(tracks, index);
    return index;
}

/** Lowercase, accents stripped, punctuation collapsed. */
function normalize(text: string): string {
    return text
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

/** "Get Lucky (feat. …)" and "Get Lucky [Radio Edit]" share a key with "Get Lucky". */
function titleKey(title: string): string {
    return normalize(title.replace(/[([][^)\]]*[)\]]/g, " ")) || normalize(title);
}
