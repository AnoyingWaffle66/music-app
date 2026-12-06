import { formatBytes, formatTime, songCount } from "./format";
import { matchesWords, searchWords, trackMatches } from "./match-words";
import { searchFor, showLibraryTop, useSearchQuery } from "./search-query";

describe("format", () => {
    it("formats times, treating bad ones as zero", () => {
        expect(formatTime(0)).toBe("0:00");
        expect(formatTime(65.9)).toBe("1:05");
        expect(formatTime(3725)).toBe("1:02:05");
        expect(formatTime(-3)).toBe("0:00");
        expect(formatTime(NaN)).toBe("0:00");
    });

    it("formats sizes", () => {
        expect(formatBytes(2048)).toBe("2 KB");
        expect(formatBytes(5 * 1024 * 1024)).toBe("5 MB");
        expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
    });

    it("counts songs", () => {
        expect(songCount(1)).toBe("1 song");
        expect(songCount(0)).toBe("0 songs");
    });
});

describe("match-words", () => {
    it("matches every word anywhere, ignoring case", () => {
        expect(searchWords("  Foo   BAR ")).toEqual(["foo", "bar"]);
        expect(matchesWords("Bar of Foo", ["foo", "bar"])).toBe(true);
        expect(matchesWords("Foo", ["foo", "bar"])).toBe(false);
        const track = { id: "a", title: "Song", artist: "Band", album: "Live", sourceId: "", uri: "" };
        expect(trackMatches(track, searchWords("band live"))).toBe(true);
        expect(trackMatches({ ...track, artist: undefined, album: undefined }, ["band"])).toBe(false);
    });
});

describe("search-query", () => {
    it("searches from other screens and goes back to the top", () => {
        searchFor("abc", "online");
        expect(useSearchQuery.getState()).toMatchObject({ query: "abc", scope: "online" });
        searchFor("x");
        expect(useSearchQuery.getState().scope).toBe("library");
        showLibraryTop();
        expect(useSearchQuery.getState()).toMatchObject({ query: "", scope: "library", toTop: 1 });
        useSearchQuery.getState().setQuery("q");
        useSearchQuery.getState().setScope("online");
        expect(useSearchQuery.getState()).toMatchObject({ query: "q", scope: "online" });
    });
});
