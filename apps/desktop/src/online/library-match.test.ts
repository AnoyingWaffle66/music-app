import type { OnlineTrack } from "@music/shared-types";
import { describe, expect, it } from "vitest";
import { track } from "../test/fixtures";
import { findInLibrary, findMatchInLibrary, normalize } from "./library-match";

function online(fields: Partial<OnlineTrack> = {}): OnlineTrack {
    return {
        recordingId: "mb-1",
        title: "Get Lucky",
        artistCredit: "Daft Punk feat. Pharrell Williams",
        artists: [{ id: "x", name: "Daft Punk" }],
        lengthMs: 248_000,
        isrc: null,
        ...fields,
    } as OnlineTrack;
}

describe("normalize", () => {
    it("lowercases, strips accents and collapses punctuation", () => {
        expect(normalize("  Beyoncé — Halo!! ")).toBe("beyonce halo");
        expect(normalize("AC/DC")).toBe("ac dc");
    });
});

describe("findInLibrary", () => {
    it("matches by MusicBrainz recording id first", () => {
        const byId = track({ musicbrainzRecordingId: "mb-1", title: "Other" });
        expect(findInLibrary(online(), [track(), byId])).toBe(byId);
    });

    it("ignores the recording id of Deezer results", () => {
        const byId = track({ musicbrainzRecordingId: "mb-1", title: "Other" });
        expect(findInLibrary(online({ source: "deezer" } as Partial<OnlineTrack>), [byId])).toBeNull();
    });

    it("matches by ISRC, ignoring case", () => {
        const byIsrc = track({ isrc: "usqx91300108", title: "Other" });
        expect(findInLibrary(online({ isrc: "USQX91300108" }), [byIsrc])).toBe(byIsrc);
    });

    it("matches by title, artist and length", () => {
        const fuzzy = track({ title: "Get Lucky (Radio Edit)", artist: "Daft Punk, Pharrell", duration: 250 });
        expect(findInLibrary(online(), [fuzzy])).toBe(fuzzy);
    });

    it("rejects a different length, artist, or a file already identified", () => {
        expect(findInLibrary(online(), [track({ title: "Get Lucky", artist: "Daft Punk", duration: 300 })])).toBeNull();
        expect(findInLibrary(online(), [track({ title: "Get Lucky", artist: "Someone" })])).toBeNull();
        expect(findInLibrary(online(), [track({ title: "Get Lucky", artist: "Daft Punk", musicbrainzRecordingId: "mb-9" })])).toBeNull();
    });

    it("accepts a fuzzy match without a known length, and uses the credit without artists", () => {
        const noLength = track({ title: "Get Lucky", artist: "Daft Punk" });
        expect(findInLibrary(online({ lengthMs: null }), [noLength])).toBe(noLength);
        const songWithoutDuration = track({ title: "Get Lucky", artist: "Daft Punk feat. Pharrell Williams" });
        expect(findInLibrary(online({ artists: [] }), [songWithoutDuration])).toBe(songWithoutDuration);
    });
});

describe("findMatchInLibrary", () => {
    it("needs an artist for a fuzzy match", () => {
        const tracks = [track({ title: "Song", artist: "A" }), track({ title: "Song", artist: undefined })];
        expect(findMatchInLibrary({ recordingId: null, isrc: null, title: "Song", artist: "", lengthMs: null }, tracks)).toBeNull();
        expect(findMatchInLibrary({ recordingId: null, isrc: null, title: "Song", artist: "zz", lengthMs: null }, tracks)).toBeNull();
    });

    it("uses the whole title when it's all brackets", () => {
        const t = track({ title: "(Intro)", artist: "A" });
        expect(findMatchInLibrary({ recordingId: null, isrc: null, title: "(Intro)", artist: "A", lengthMs: null }, [t])).toBe(t);
    });

    it("indexes each library array once", () => {
        const tracks = [track({ title: "One", artist: "A" }), track({ title: "One", artist: "B" })];
        expect(findMatchInLibrary({ recordingId: null, isrc: null, title: "One", artist: "B", lengthMs: null }, tracks)).toBe(tracks[1]);
        expect(findMatchInLibrary({ recordingId: null, isrc: null, title: "One", artist: "A", lengthMs: null }, tracks)).toBe(tracks[0]);
    });
});
