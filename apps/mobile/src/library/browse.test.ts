import { renderHook } from "@testing-library/react-native";
import type { Track } from "@music/shared-types";
import { artistKey, useAlbums, useArtist, useArtists } from "./browse";
import { useLibrary } from "./library-store";

const song = (id: string, artist: string, album: string, year?: number): Track => ({ id, title: id, artist, album, year, sourceId: "s", uri: `/m/${id}` }) as Track;

describe("browse", () => {
    it("groups the library into albums and artists, and an artist's page", async () => {
        const tracks = [song("1", "Band", "First", 2001), song("2", "Band", "Second", 2005), song("3", "Solo", "Alone")];
        useLibrary.setState({ tracks, byId: new Map(tracks.map(t => [t.id, t])) });
        expect((await renderHook(() => useAlbums())).result.current.map(a => a.name).sort()).toEqual(["Alone", "First", "Second"]);
        expect((await renderHook(() => useArtists())).result.current.map(a => a.name).sort()).toEqual(["Band", "Solo"]);
        const { result } = await renderHook(() => useArtist(artistKey("Band")));
        expect(result.current.artist?.name).toBe("Band");
        expect(result.current.albums.map(a => a.name)).toEqual(["Second", "First"]);
        expect(result.current.songs.map(s => s.id)).toEqual(["1", "2"]);
    });
});
