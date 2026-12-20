/**
 * A song's lyrics, from its `.lrc` file (matches `LyricsResult` in
 * crates/music-core/src/lyrics/mod.rs).
 *
 * - `found`: `lrc` holds timestamped lines, or plain text when unsynced.
 * - `none`: LRCLIB had nothing (remembered; only a fresh search asks again).
 * - `instrumental`: LRCLIB says the song has no words.
 */
export type LyricsStatus = "found" | "none" | "instrumental";

export interface LyricsResult {
    status: LyricsStatus;
    lrc?: string;
}
