import type { OnlineTrack, Track } from "@music/shared-types";
import { findInLibrary, findMatchInLibrary, normalize, type MatchInput } from "./library-match";

const track = (id: string, change: Partial<Track> = {}): Track => ({
    id,
    title: "Get Lucky",
    artist: "Daft Punk feat. Pharrell Williams",
    duration: 248,
    sourceId: "s",
    uri: `${id}.m4a`,
    ...change,
});
const input = (change: Partial<MatchInput> = {}): MatchInput => ({
    recordingId: null,
    isrc: null,
    title: "Get Lucky",
    artist: "Daft Punk",
    lengthMs: 248_000,
    ...change,
});

describe("normalize", () => {
    it("lowercases, strips accents and collapses punctuation", () => {
        expect(normalize("  Beyoncé — Déjà Vu!! ")).toBe("beyonce deja vu");
        expect(normalize("AC/DC")).toBe("ac dc");
        expect(normalize("Сплин")).toBe("сплин");
    });
});

describe("matching", () => {
    it("matches by recording id first, then by ISRC in any case", () => {
        const byId = track("id", { musicbrainzRecordingId: "mb-1", title: "Other" });
        const byIsrc = track("isrc", { isrc: "usqx91300108", title: "Other" });
        const tracks = [byId, byIsrc];
        expect(findMatchInLibrary(input({ recordingId: "mb-1" }), tracks)).toBe(byId);
        expect(findMatchInLibrary(input({ recordingId: "mb-2", isrc: "USQX91300108" }), tracks)).toBe(byIsrc);
    });

    it("matches by title, ignoring bracketed parts, when the artist and length agree", () => {
        const song = track("a", { title: "Get Lucky (feat. Pharrell Williams)" });
        expect(findMatchInLibrary(input({ title: "Get Lucky [Radio Edit]" }), [song])).toBe(song);
        expect(findMatchInLibrary(input({ lengthMs: 251_000 }), [song])).toBe(song);
        expect(findMatchInLibrary(input({ lengthMs: 252_000 }), [song])).toBeNull();
        expect(findMatchInLibrary(input({ artist: "Pharrell" }), [song])).toBe(song);
        expect(findMatchInLibrary(input({ artist: "Justice" }), [song])).toBeNull();
        expect(findMatchInLibrary(input({ title: "Instant Crush" }), [song])).toBeNull();
    });

    it("ignores length when either side doesn't know it", () => {
        expect(findMatchInLibrary(input({ lengthMs: null }), [track("a")])).not.toBeNull();
        expect(findMatchInLibrary(input({ lengthMs: 1 }), [track("a", { duration: undefined })])).not.toBeNull();
    });

    it("needs an artist", () => {
        expect(findMatchInLibrary(input({ artist: "!!" }), [track("a")])).toBeNull();
        expect(findMatchInLibrary(input(), [track("a", { artist: undefined })])).toBeNull();
    });

    it("doesn't fuzzy-match songs already identified by recording id", () => {
        const explicit = track("a", { musicbrainzRecordingId: "explicit" });
        expect(findMatchInLibrary(input({ recordingId: "clean" }), [explicit])).toBeNull();
    });

    it("keeps titles made only of brackets", () => {
        const song = track("a", { title: "(Untitled)" });
        expect(findMatchInLibrary(input({ title: "(Untitled)" }), [song])).toBe(song);
    });

    it("lists every song with the same title", () => {
        const first = track("a", { artist: "Someone Else" });
        const second = track("b");
        expect(findMatchInLibrary(input(), [first, second])).toBe(second);
    });

    it("reuses its index for the same library array", () => {
        const tracks = [track("a")];
        expect(findMatchInLibrary(input(), tracks)).toBe(tracks[0]);
        // Changing the array in place isn't seen: the store replaces it instead.
        tracks.push(track("b", { title: "New" }));
        expect(findMatchInLibrary(input({ title: "New" }), tracks)).toBeNull();
        expect(findMatchInLibrary(input({ title: "New" }), [...tracks])).toBe(tracks[1]);
    });
});

describe("online results", () => {
    const result = (change: Partial<OnlineTrack> = {}): OnlineTrack => ({
        source: "musicbrainz" as never,
        recordingId: "mb-1",
        title: "Get Lucky",
        artistCredit: "Daft Punk feat. Pharrell Williams",
        artists: [{ name: "Daft Punk" } as never],
        disambiguation: null,
        lengthMs: null,
        isrc: null,
        release: null,
        coverUrl: null,
        previewUrl: null,
        ...change,
    });

    it("uses the recording id of MusicBrainz results only", () => {
        const song = track("a", { musicbrainzRecordingId: "mb-1", title: "x" });
        expect(findInLibrary(result(), [song])).toBe(song);
        expect(findInLibrary(result({ source: "deezer" as never, recordingId: "mb-1" }), [song])).toBeNull();
    });

    it("matches on the first artist, or the credit without artists", () => {
        expect(findInLibrary(result({ recordingId: "x" }), [track("a")])).not.toBeNull();
        expect(findInLibrary(result({ recordingId: "x", artists: [], artistCredit: "Pharrell Williams" }), [track("a")])).not.toBeNull();
    });
});
