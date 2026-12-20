jest.mock("./download-store", () => {
    const { create } = jest.requireActual("zustand");
    return {
        useDownloads: create(() => ({ jobs: {} })),
        isRestartable: (job: { state: string }) => job.state === "failed" || job.state === "needsChoice",
        startDownload: jest.fn(async () => {}),
        cancelDownload: jest.fn(),
    };
});
jest.mock("./preview", () => {
    const { create } = jest.requireActual("zustand");
    return { usePreview: create(() => ({ recordingId: null, loading: false })), togglePreview: jest.fn(async () => {}), stopPreview: jest.fn() };
});
const mockSearch = { current: null as unknown, calls: [] as unknown[][] };
jest.mock("./online-search", () => ({
    MIN_QUERY_LENGTH: 2,
    useOnlineSearch: (...args: unknown[]) => {
        mockSearch.calls.push(args);
        return mockSearch.current;
    },
}));
jest.mock("../spotify/import-store", () => ({
    chooseImportMatch: jest.fn(async () => {}),
    // The real one is tested with the import store; here titles have nothing to strip.
    coreTitle: (title: string) => title,
}));
jest.mock("../library/library-store", () => {
    const { create } = jest.requireActual("zustand");
    return { useLibrary: create(() => ({ tracks: [] })) };
});
jest.mock("expo-router", () => ({ router: { push: jest.fn() } }));
// Icons as their names, so a test can tell which one shows.
jest.mock("@expo/vector-icons", () => {
    const { Text } = jest.requireActual("react-native");
    return { MaterialIcons: ({ name }: { name: string }) => <Text>{`icon:${name}`}</Text> };
});

import type { OnlineTrack, SpotifyTrack, Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import { allByProps, byProps } from "../../test/queries";
import { useLibrary } from "../library/library-store";
import { chooseImportMatch, type ImportItem } from "../spotify/import-store";
import { cancelDownload, startDownload, useDownloads, type DownloadJob } from "./download-store";
import { MatchSheet } from "./MatchSheet";
import type { OnlineSearch } from "./online-search";
import { OnlineRow } from "./OnlineRow";
import { stopPreview, togglePreview, usePreview } from "./preview";
import { SourceStatus, SourceToggle } from "./SourceToggle";

const online = (id: string, change: Partial<OnlineTrack> = {}): OnlineTrack => ({
    source: "deezer",
    recordingId: `deezer:${id}`,
    title: `Song ${id}`,
    artistCredit: "Band",
    artists: [{ id: "x", name: "Band" }] as OnlineTrack["artists"],
    disambiguation: null,
    lengthMs: 200_000,
    isrc: null,
    release: { id: "r", title: "Album", releaseGroupId: null, date: "2019-04-01", trackNumber: 1, trackCount: 10, discNumber: null, albumArtist: null, primaryType: null },
    coverUrl: "https://cdn/cover.jpg",
    previewUrl: "https://cdn/preview.mp3",
    ...change,
});
const search = (change: Partial<OnlineSearch> = {}): OnlineSearch => ({ active: true, results: [], pending: false, error: null, retry: jest.fn(), ...change });
const setStore = (store: unknown, state: object) => act(async () => (store as { setState: (s: object) => void }).setState(state));
const job = (state: string, change: Partial<DownloadJob> = {}) => ({ track: online("a"), jobId: "j", state, progress: null, error: null, candidates: [], ...change });
const spinning = () => screen.container.queryAll(node => node.type === "ActivityIndicator").length > 0;
const libraryTrack = (change: Partial<Track> = {}): Track => ({ id: "t1", title: "Song a", artist: "Band", duration: 200, sourceId: "s", uri: "a.m4a", ...change });

beforeEach(() => {
    jest.clearAllMocks();
    mockSearch.calls = [];
    mockSearch.current = search();
    (useDownloads as unknown as { setState: (s: object) => void }).setState({ jobs: {} });
    (usePreview as unknown as { setState: (s: object) => void }).setState({ recordingId: null, loading: false });
    (useLibrary as unknown as { setState: (s: object) => void }).setState({ tracks: [] });
});

describe("SourceToggle", () => {
    const radios = () => screen.getAllByRole("radio").map(r => [r.props.children?.props?.children ?? "", r.props.accessibilityState.checked]);
    const checked = (name: string) => screen.getByRole("radio", { name }).props.accessibilityState.checked;

    it("shows the picked source", async () => {
        await render(<SourceToggle source="musicbrainz" onChange={jest.fn()} search={search({ results: [online("a")] })} />);
        expect(checked("Deezer")).toBe(false);
        expect(checked("MusicBrainz")).toBe(true);
    });

    it("shows where the results came from before one is picked, or nothing yet", async () => {
        const { rerender } = await render(<SourceToggle source={null} onChange={jest.fn()} search={search({ results: [online("a", { source: "musicbrainz" })] })} />);
        expect(checked("MusicBrainz")).toBe(true);
        await rerender(<SourceToggle source={null} onChange={jest.fn()} search={search()} />);
        expect(checked("Deezer")).toBe(false);
        expect(checked("MusicBrainz")).toBe(false);
        expect(radios()).toHaveLength(2);
    });

    it("reports a pick", async () => {
        const onChange = jest.fn();
        await render(<SourceToggle source={null} onChange={onChange} search={search()} />);
        await fireEvent.press(screen.getByRole("radio", { name: "MusicBrainz" }));
        expect(onChange).toHaveBeenCalledWith("musicbrainz");
    });
});

describe("SourceStatus", () => {
    it("shows nothing when settled on the source asked for", async () => {
        await render(<SourceStatus source={null} search={search({ results: [online("a")] })} />);
        expect(screen.toJSON()).toBeNull();
        await render(<SourceStatus source="musicbrainz" search={search({ results: [online("a", { source: "musicbrainz" })] })} />);
        expect(screen.toJSON()).toBeNull();
    });

    it("spins while searching", async () => {
        await render(<SourceStatus source="deezer" search={search({ pending: true })} />);
        expect(spinning()).toBe(true);
        expect(screen.queryByText(/Deezer had none/)).toBeNull();
    });

    it("says when Deezer found nothing and the results are MusicBrainz's", async () => {
        await render(<SourceStatus source={null} search={search({ results: [online("a", { source: "musicbrainz" })] })} />);
        expect(screen.getByText("Deezer had none: showing MusicBrainz")).toBeOnTheScreen();
    });
});

describe("OnlineRow", () => {
    const row = (props: Partial<Parameters<typeof OnlineRow>[0]> = {}) => render(<OnlineRow track={online("a")} inLibrary={null} {...props} />);
    const pressRow = () => fireEvent.press(screen.getByText("Song a"));
    const icon = (name: string) => screen.queryByText(`icon:${name}`) !== null;

    it("shows the song with its credit, version, album and year", async () => {
        await row({ track: online("a", { disambiguation: "radio edit" }) });
        expect(screen.getByText("Band · radio edit · Album · 2019")).toBeOnTheScreen();
        expect(screen.getByText("3:20")).toBeOnTheScreen();
        expect(icon("file-download")).toBe(true);
    });

    it("leaves out what isn't known", async () => {
        await row({ track: online("a", { release: null, lengthMs: null }) });
        expect(screen.getByText("Band")).toBeOnTheScreen();
        expect(screen.queryByText("3:20")).toBeNull();
    });

    it("downloads a song on a tap", async () => {
        await row();
        await pressRow();
        expect(startDownload).toHaveBeenCalledWith(online("a"));
    });

    it("shows a download's progress and cancels it on a tap", async () => {
        await setStore(useDownloads, { jobs: { "deezer:a": job("downloading", { progress: 0.42 }) } });
        await row();
        expect(screen.getByText("Downloading 42%")).toBeOnTheScreen();
        expect(icon("close")).toBe(true);
        await pressRow();
        expect(cancelDownload).toHaveBeenCalledWith("deezer:a");
        await setStore(useDownloads, { jobs: { "deezer:a": job("matching") } });
        expect(screen.getByText("Finding the audio")).toBeOnTheScreen();
    });

    it("retries a failed download", async () => {
        await setStore(useDownloads, { jobs: { "deezer:a": job("failed", { error: "x" }) } });
        await row();
        expect(screen.getByText("Failed")).toBeOnTheScreen();
        expect(icon("refresh")).toBe(true);
        await pressRow();
        expect(startDownload).toHaveBeenCalled();
    });

    it("sends a download needing a video choice to the downloads screen", async () => {
        await setStore(useDownloads, { jobs: { "deezer:a": job("needsChoice") } });
        await row();
        expect(screen.getByText("Choose a video")).toBeOnTheScreen();
        expect(icon("help-outline")).toBe(true);
        await pressRow();
        expect(router.push).toHaveBeenCalledWith("/downloads");
        expect(startDownload).not.toHaveBeenCalled();
    });

    it("plays a song that's already in the library", async () => {
        const onPlay = jest.fn();
        const have = libraryTrack();
        await row({ inLibrary: have, onPlay });
        expect(icon("check-circle")).toBe(true);
        await pressRow();
        expect(onPlay).toHaveBeenCalledWith(have);
        expect(startDownload).not.toHaveBeenCalled();
    });

    it("does nothing for a song in the library without a way to play it", async () => {
        await row({ inLibrary: libraryTrack() });
        await pressRow();
        expect(startDownload).not.toHaveBeenCalled();
    });

    it("previews a Deezer song from its cover, showing while it loads and plays", async () => {
        await row();
        const cover = byProps({ hitSlop: 6 });
        await fireEvent.press(cover);
        expect(togglePreview).toHaveBeenCalledWith(online("a"));
        expect(icon("play-arrow")).toBe(true);
        await setStore(usePreview, { recordingId: "deezer:a", loading: true });
        expect(icon("play-arrow")).toBe(false);
        expect(spinning()).toBe(true);
        await setStore(usePreview, { recordingId: "deezer:a", loading: false });
        expect(icon("stop")).toBe(true);
        await setStore(usePreview, { recordingId: "deezer:b", loading: true });
        expect(icon("play-arrow")).toBe(true);
    });

    it("has no preview for a MusicBrainz song", async () => {
        await row({ track: online("a", { source: "musicbrainz", recordingId: "mb-a" }) });
        expect(icon("play-arrow")).toBe(false);
        expect(byProps({ hitSlop: 6 }).props.onPress).toBeUndefined();
    });

    it("shows a note when there's no cover, or it fails to load", async () => {
        await row({ track: online("a", { coverUrl: null }) });
        expect(icon("music-note")).toBe(true);
        await row();
        expect(icon("music-note")).toBe(false);
        await act(async () => byProps({ recyclingKey: "deezer:a" }).props.onError({ nativeEvent: { error: "404" } }));
        expect(icon("music-note")).toBe(true);
    });

    describe("as a choice", () => {
        it("picks the song on a tap, ignoring its download, and shows how far its length is off", async () => {
            const onPick = jest.fn();
            await setStore(useDownloads, { jobs: { "deezer:a": job("downloading", { progress: 0.5 }) } });
            await row({ onPick, expectedSeconds: 190 });
            expect(screen.queryByText(/Downloading/)).toBeNull();
            expect(screen.getByText("+10s")).toBeOnTheScreen();
            expect(icon("file-download")).toBe(false);
            await pressRow();
            expect(onPick).toHaveBeenCalledWith(online("a"));
            expect(cancelDownload).not.toHaveBeenCalled();
        });

        it("marks a choice already in the library", async () => {
            await row({ onPick: jest.fn(), inLibrary: libraryTrack(), track: online("a", { lengthMs: null }) });
            expect(icon("check-circle")).toBe(true);
        });
    });
});

describe("MatchSheet", () => {
    const spotify: SpotifyTrack = { spotifyId: "sp1", title: "Song a", artists: ["Band", "Friend"], album: "Album", durationMs: 190_000, isrc: null, addedAt: null };
    const item: ImportItem = { spotify, status: "noMatch" as ImportItem["status"], online: null, error: null };

    it("is closed without an item", async () => {
        await render(<MatchSheet item={null} onClose={jest.fn()} />);
        expect(screen.queryByText(/Find/)).toBeNull();
    });

    it("searches for the song by its artist and title, showing what's wanted", async () => {
        mockSearch.current = search({ results: [online("a"), online("b")] });
        await render(<MatchSheet item={item} onClose={jest.fn()} />);
        expect(screen.getByText("Find “Song a”")).toBeOnTheScreen();
        expect(screen.getByText("Band, Friend · Album · 3:10")).toBeOnTheScreen();
        expect(mockSearch.calls.at(-1)).toEqual(["Band Song a", true, null]);
        expect(screen.getByText("Song b")).toBeOnTheScreen();
        // Lengths compared with the Spotify song's.
        expect(screen.getAllByText("+10s")).toHaveLength(2);
    });

    it("leaves out what Spotify didn't say", async () => {
        await render(<MatchSheet item={{ ...item, spotify: { ...spotify, artists: [], album: null, durationMs: 0 } }} onClose={jest.fn()} />);
        expect(mockSearch.calls.at(-1)?.[0]).toBe("Song a");
        expect(screen.queryByText(/·/)).toBeNull();
    });

    it("searches what's typed, on the source picked", async () => {
        await render(<MatchSheet item={item} onClose={jest.fn()} />);
        await fireEvent.changeText(screen.getByPlaceholderText("Search for the song"), "Band Song a live");
        await fireEvent.press(screen.getByRole("radio", { name: "MusicBrainz" }));
        expect(mockSearch.calls.at(-1)).toEqual(["Band Song a live", true, "musicbrainz"]);
    });

    it("picks a result: it's downloaded and the sheet closes", async () => {
        const onClose = jest.fn();
        mockSearch.current = search({ results: [online("a")] });
        await render(<MatchSheet item={item} onClose={onClose} />);
        await fireEvent.press(screen.getByText("Song a"));
        expect(chooseImportMatch).toHaveBeenCalledWith("sp1", online("a"));
        expect(stopPreview).toHaveBeenCalled();
        expect(onClose).toHaveBeenCalled();
    });

    it("marks a result that's already in the library", async () => {
        (useLibrary as unknown as { setState: (s: object) => void }).setState({ tracks: [libraryTrack()] });
        mockSearch.current = search({ results: [online("a")] });
        await render(<MatchSheet item={item} onClose={jest.fn()} />);
        expect(screen.getAllByText("icon:check-circle")).toHaveLength(1);
    });

    it("shows at most 25 results", async () => {
        mockSearch.current = search({ results: Array.from({ length: 30 }, (_, i) => online(`${i}`)) });
        await render(<MatchSheet item={item} onClose={jest.fn()} />);
        expect(byProps({ data: undefined, keyExtractor: Function }).props.data).toHaveLength(25);
    });

    it("spins while the first results are on their way", async () => {
        mockSearch.current = search({ pending: true });
        await render(<MatchSheet item={item} onClose={jest.fn()} />);
        expect(spinning()).toBe(true);
        expect(screen.queryByText(/Nothing found/)).toBeNull();
    });

    it("asks for more letters, says when nothing was found, and retries after an error", async () => {
        await render(<MatchSheet item={item} onClose={jest.fn()} />);
        expect(screen.getByText("Nothing found. Try other words.")).toBeOnTheScreen();
        await fireEvent.changeText(screen.getByPlaceholderText("Search for the song"), "a");
        expect(screen.getByText("Type at least two letters.")).toBeOnTheScreen();
        const retry = jest.fn();
        mockSearch.current = search({ error: "The server is offline.", retry });
        await fireEvent.changeText(screen.getByPlaceholderText("Search for the song"), "Band");
        await fireEvent.press(screen.getByText("The server is offline. Tap to try again."));
        expect(retry).toHaveBeenCalled();
    });

    it("closes from the backdrop or the back button, stopping a preview", async () => {
        const onClose = jest.fn();
        await render(<MatchSheet item={item} onClose={onClose} />);
        await act(async () => byProps({ onRequestClose: Function }).props.onRequestClose());
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(stopPreview).toHaveBeenCalledTimes(1);
    });
});
