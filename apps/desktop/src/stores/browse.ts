import { useMemo } from "react";
import { artistDetail, groupAlbums, groupArtists, type Album, type Artist } from "@music/library";
import type { Track } from "@music/shared-types";
import { useLibraryStore } from "./library-store";

/**
 * Albums and artists, grouped from the library (the grouping is shared with
 * the mobile app, in @music/library).
 */

export function useAlbums(): Album[] {
    const tracks = useLibraryStore(state => state.tracks);
    return useMemo(() => groupAlbums(tracks), [tracks]);
}

export function useArtists(): Artist[] {
    const tracks = useLibraryStore(state => state.tracks);
    return useMemo(() => groupArtists(tracks), [tracks]);
}

export function useAlbum(key: string): Album | null {
    const albums = useAlbums();
    return useMemo(() => albums.find(album => album.key === key) ?? null, [albums, key]);
}

/** The artist's albums (newest first), then their songs sorted by album and title. */
export function useArtist(key: string): { artist: Artist | null; albums: Album[]; songs: Track[] } {
    const artists = useArtists();
    const albums = useAlbums();
    return useMemo(() => artistDetail(key, artists, albums), [artists, albums, key]);
}
