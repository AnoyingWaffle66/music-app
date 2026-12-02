import type { PlaybackSource, Playlist } from "@music/shared-types";

export const ALL_SONGS_SOURCE: PlaybackSource = { kind: "library", name: "All Songs" };

/** A single song played from search results. */
export const SEARCH_SOURCE: PlaybackSource = { kind: "search", name: "Search" };

export const LIKED_SONGS_SOURCE: PlaybackSource = { kind: "liked", name: "Liked Songs" };

export function playlistSource(playlist: Playlist): PlaybackSource {
    return { kind: "playlist", id: playlist.id, name: playlist.name };
}

export const HISTORY_SOURCE: PlaybackSource = { kind: "history", name: "Recently played" };
