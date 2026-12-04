import { useMemo } from "react";
import { resolveAlbums, resolveArtist, resolveArtists } from "@music/library";
import { useLibrary } from "./library-store";

export function useAlbums() {
    const albums = useLibrary(state => state.catalog.albums);
    const tracks = useLibrary(state => state.byId);
    return useMemo(() => resolveAlbums(albums, tracks), [albums, tracks]);
}

export function useArtists() {
    const artists = useLibrary(state => state.catalog.artists);
    const tracks = useLibrary(state => state.byId);
    return useMemo(() => resolveArtists(artists, tracks), [artists, tracks]);
}

export function useAlbum(key: string) {
    return useAlbums().find(album => album.key === key) ?? null;
}

export function useArtist(key: string) {
    const artists = useArtists();
    const albums = useAlbums();
    return useMemo(() => resolveArtist(key, artists, albums), [artists, albums, key]);
}

export type { Album, Artist } from "@music/library";
