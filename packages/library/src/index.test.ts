import type { Track } from "@music/shared-types";
import { describe, expect, it } from "vitest";
import {
    albumKey,
    albumOrder,
    artistDetail,
    artistKey,
    artistNames,
    groupAlbums,
    groupArtists,
    isSingleArtist,
    primaryArtist,
    UNKNOWN_ARTIST,
    VARIOUS_ARTISTS,
} from "./index";

let n = 0;
function track(fields: Partial<Track> = {}): Track {
    n++;
    return { id: `t${n}`, title: `Song ${n}`, sourceId: "local", uri: `/m/${n}.mp3`, ...fields };
}

describe("artistNames", () => {
    it("is empty without an artist", () => {
        expect(artistNames(undefined)).toEqual([]);
        expect(artistNames("")).toEqual([]);
    });

    it("splits commas and featured artists", () => {
        expect(artistNames("A, B feat. C & D")).toEqual(["A", "B", "C", "D"]);
        expect(artistNames("A ft C")).toEqual(["A", "C"]);
        expect(artistNames("A featuring C, D")).toEqual(["A", "C", "D"]);
    });

    it("keeps '&' in a main name and 'X, The Y' together", () => {
        expect(artistNames("Simon & Garfunkel")).toEqual(["Simon & Garfunkel"]);
        expect(artistNames("Tyler, The Creator")).toEqual(["Tyler, The Creator"]);
    });

    it("drops duplicates and blanks", () => {
        expect(artistNames("A, A, , B")).toEqual(["A", "B"]);
    });
});

describe("primaryArtist and keys", () => {
    it("takes the first credited artist", () => {
        expect(primaryArtist("Daft Punk, Pharrell Williams")).toBe("Daft Punk");
        expect(primaryArtist(undefined)).toBeNull();
    });

    it("normalizes keys", () => {
        expect(albumKey("  Discovery ")).toBe("discovery");
        expect(artistKey(" Daft PUNK")).toBe("daft punk");
    });

    it("knows which album artists have a page", () => {
        expect(isSingleArtist("X")).toBe(true);
        expect(isSingleArtist(VARIOUS_ARTISTS)).toBe(false);
        expect(isSingleArtist(UNKNOWN_ARTIST)).toBe(false);
    });
});

describe("albumOrder", () => {
    it("sorts by disc, track number, then title", () => {
        const a = track({ title: "b", discNumber: 2, trackNumber: 1 });
        const b = track({ title: "a", trackNumber: 3 });
        const c = track({ title: "z", trackNumber: 1 });
        const d = track({ title: "a", trackNumber: 1 });
        const e = track({ title: "x" });
        expect([a, b, c, d, e].sort(albumOrder)).toEqual([e, d, c, b, a]);
    });
});

describe("groupAlbums", () => {
    it("groups by album name, ignoring case and tracks without an album", () => {
        const one = track({ album: "Discovery", artist: "Daft Punk", trackNumber: 2 });
        const two = track({ album: "discovery ", artist: "Daft Punk feat. Romanthony", trackNumber: 1, year: 2001 });
        const loose = track({ album: "  " });
        const none = track();
        const albums = groupAlbums([one, two, loose, none]);
        expect(albums).toHaveLength(1);
        // The name comes from the first song in album order, trimmed.
        expect(albums[0]).toMatchObject({ key: "discovery", name: "discovery", artist: "Daft Punk", year: 2001 });
        expect(albums[0].tracks).toEqual([two, one]);
    });

    it("names albums with several or no artists", () => {
        const albums = groupAlbums([
            track({ album: "Mix", artist: "A" }),
            track({ album: "Mix", artist: "B" }),
            track({ album: "anon" }),
        ]);
        expect(albums.map(album => [album.name, album.artist, album.year])).toEqual([
            ["anon", UNKNOWN_ARTIST, undefined],
            ["Mix", VARIOUS_ARTISTS, undefined],
        ]);
    });
});

describe("groupArtists", () => {
    it("credits every artist and counts their albums", () => {
        const a = track({ artist: "A feat. B", album: "X" });
        const b = track({ artist: "a", album: "Y" });
        const c = track({ artist: "B" });
        const artists = groupArtists([a, b, c, track()]);
        expect(artists.map(artist => [artist.name, artist.tracks.length, artist.albums])).toEqual([
            ["A", 2, 2],
            ["B", 2, 1],
        ]);
    });
});

describe("artistDetail", () => {
    it("is empty for an unknown artist", () => {
        expect(artistDetail("nobody", [], [])).toEqual({ artist: null, albums: [], songs: [] });
    });

    it("lists the artist's albums newest first and songs by album", () => {
        const old = track({ artist: "A", album: "Old", year: 1990, trackNumber: 1 });
        const fresh2 = track({ artist: "A", album: "New", year: 2020, trackNumber: 2 });
        const fresh1 = track({ artist: "A", album: "New", trackNumber: 1 });
        const single = track({ artist: "A" });
        const undated = track({ artist: "A", album: "Undated" });
        const other = track({ artist: "B", album: "Other" });
        const all = [old, fresh2, fresh1, single, undated, other];
        const detail = artistDetail("a", groupArtists(all), groupAlbums(all));
        expect(detail.artist?.name).toBe("A");
        expect(detail.albums.map(album => album.name)).toEqual(["New", "Old", "Undated"]);
        expect(detail.songs).toEqual([fresh1, fresh2, old, undated, single]);
    });
});
