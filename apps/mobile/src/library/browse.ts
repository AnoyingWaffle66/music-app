import { useMemo } from "react";
import type { Track } from "@music/shared-types";
import { artistDetail, groupAlbums, groupArtists, type Album, type Artist } from "@music/library";
import { useLibrary } from "./library-store";

/**
 * Albums and artists, grouped from the library on the phone (the grouping
 * itself is shared with the desktop app, in @music/library).
 */

export {
    albumKey,
    artistKey,
    artistNames,
    groupAlbums,
    groupArtists,
    primaryArtist,
    VARIOUS_ARTISTS,
    type Album,
    type Artist,
} from "@music/library";

export function useAlbums(): Album[] {
    const tracks = useLibrary(state => state.tracks);
    return useMemo(() => groupAlbums(tracks), [tracks]);
}

export function useArtists(): Artist[] {
    const tracks = useLibrary(state => state.tracks);
    return useMemo(() => groupArtists(tracks), [tracks]);
}

/** The artist's albums (newest first), then their songs sorted by album and title. */
export function useArtist(key: string): { artist: Artist | null; albums: Album[]; songs: Track[] } {
    const artists = useArtists();
    const allAlbums = useAlbums();
    return useMemo(() => artistDetail(key, artists, allAlbums), [artists, allAlbums, key]);
}
