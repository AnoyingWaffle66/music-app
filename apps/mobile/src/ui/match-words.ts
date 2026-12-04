import type { Track } from "@music/shared-types";

/** The lowercase words of a search, for {@link matchesWords}. */
export function searchWords(query: string): string[] {
    return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Every word appears somewhere in `text` (case ignored). */
export function matchesWords(text: string, words: string[]): boolean {
    const haystack = text.toLowerCase();
    return words.every(word => haystack.includes(word));
}

/** A song matches by its title, artist or album. */
export function trackMatches(track: Track, words: string[]): boolean {
    return matchesWords(`${track.title} ${track.artist ?? ""} ${track.album ?? ""}`, words);
}
