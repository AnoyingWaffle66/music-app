// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("../library/library-store", () => ({
    useLibrary: mockStore({ tracks: [], status: "ready", error: null }),
    refreshLibrary: jest.fn(async () => {}),
    rescanFolder: jest.fn(async () => {}),
}));
jest.mock("../library/folder", () => ({ pickMusicFolder: jest.fn(async () => null) }));
jest.mock("../offline/downloads", () => ({ useOffline: mockStore({ kept: new Set(["b"]) }) }));
jest.mock("../server/session", () => ({ useSession: mockStore({ status: { kind: "offline" } }) }));
const mockPlayable = { ids: null as Set<string> | null };
jest.mock("../ui/useCanPlay", () => ({ useCanPlay: () => (id: string) => mockPlayable.ids === null || mockPlayable.ids.has(id) }));
const mockScroll = { listProps: {}, overlay: null };
jest.mock("../ui/FastScroll", () => ({ useFastScroll: () => mockScroll }));
// A row that shows what it was given, and plays when pressed.
jest.mock("../ui/TrackRow", () => ({
    TRACK_ROW_HEIGHT: 64,
    ListTrackRow: ({ track, index, current, downloaded, dimmed, onPressIndex }: Record<string, never> & { track: { title: string }; onPressIndex: (index: number) => void }) =>
        mockElement(
            "Text",
            { onPress: () => onPressIndex(index) },
            [track.title, current && "current", downloaded && "downloaded", dimmed && "dimmed"].filter(Boolean).join(" "),
        ),
}));
const mockSearch = {
    calls: [] as unknown[][],
    result: { active: false, results: [] as unknown[], pending: false, error: null as string | null, retry: jest.fn() },
};
jest.mock("../online/online-search", () => ({
    MIN_QUERY_LENGTH: 2,
    useOnlineSearch: (...args: unknown[]) => {
        mockSearch.calls.push(args);
        return mockSearch.result;
    },
}));
jest.mock("../online/OnlineRow", () => ({
    ONLINE_ROW_HEIGHT: 64,
    OnlineRow: ({ track, inLibrary, onPlay }: { track: { title: string }; inLibrary: { id: string } | null; onPlay: (track: unknown) => void }) =>
        mockElement("Text", { onPress: () => onPlay(inLibrary) }, `online:${track.title}${inLibrary ? ` (have ${inLibrary.id})` : ""}`),
}));
jest.mock("../online/SourceToggle", () => ({
    SourceToggle: ({ source, onChange }: { source: string | null; onChange: (source: string) => void }) =>
        mockElement("Text", { onPress: () => onChange("musicbrainz") }, `toggle:${source}`),
    SourceStatus: ({ source }: { source: string | null }) => mockElement("Text", null, `status:${source}`),
}));

import type { OnlineTrack, Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { FlatList, Keyboard } from "react-native";
import { fakePlayer } from "../../test/fake-player";
import SongsScreen from "../app/(tabs)/index";
import { pickMusicFolder } from "../library/folder";
import { refreshLibrary, rescanFolder, useLibrary } from "../library/library-store";
import { useSession } from "../server/session";
import { updateSettings } from "../settings";
import { searchFor, showLibraryTop, useSearchQuery } from "../ui/search-query";

const song = (id: string, change: Partial<Track> = {}): Track => ({ id, title: `Song ${id}`, artist: "Band", sourceId: "s", uri: `${id}.m4a`, ...change });
const songs = [song("a"), song("b", { artist: "Other" }), song("c")];
const set = (store: unknown, state: object) => act(async () => (store as { setState: (s: object) => void }).setState(state));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const onlineTrack = (id: string, change: Partial<OnlineTrack> = {}) =>
    ({ recordingId: id, title: `Found ${id}`, artists: [], artistCredit: "Band", lengthMs: null, isrc: null, ...change }) as OnlineTrack;
const LIBRARY = { kind: "library", name: "All Songs" };

beforeEach(async () => {
    jest.clearAllMocks();
    fakePlayer.reset();
    mockPlayable.ids = null;
    mockSearch.calls = [];
    mockSearch.result = { active: false, results: [], pending: false, error: null, retry: jest.fn() };
    updateSettings({ server: null, musicFolder: "/music" });
    useSearchQuery.setState({ query: "", scope: "library", onlineSource: null, toTop: 0 });
    (useLibrary as unknown as { setState: (s: object) => void }).setState({ tracks: songs, status: "ready", error: null });
    (useSession as unknown as { setState: (s: object) => void }).setState({ status: { kind: "offline" } });
});

describe("the library", () => {
    it("spins while the library loads, or before it's known", async () => {
        await set(useLibrary, { status: "loading" });
        await render(<SongsScreen />);
        expect(screen.container.queryAll(node => node.type === "ActivityIndicator")).toHaveLength(1);
        await set(useLibrary, { status: "idle", tracks: [] });
        expect(screen.container.queryAll(node => node.type === "ActivityIndicator")).toHaveLength(1);
        await set(useLibrary, { status: "idle", tracks: songs });
        expect(screen.getByText("Song a")).toBeOnTheScreen();
    });

    it("lists every song, marking the current, kept and unplayable ones", async () => {
        fakePlayer.set({ track: songs[2] });
        mockPlayable.ids = new Set(["a", "b"]);
        await render(<SongsScreen />);
        expect(screen.getByText("3 songs")).toBeOnTheScreen();
        expect(screen.getByText("Song a")).toBeOnTheScreen();
        expect(screen.getByText("Song b downloaded")).toBeOnTheScreen();
        expect(screen.getByText("Song c current dimmed")).toBeOnTheScreen();
        expect(screen.getByPlaceholderText("Search songs, artists, albums")).toBeOnTheScreen();
    });

    it("plays a song, all of them, or shuffled", async () => {
        await render(<SongsScreen />);
        await press("Song b downloaded");
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(LIBRARY, songs, 1);
        await press("Play");
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(LIBRARY, songs, 0);
        await press("Shuffle");
        expect(fakePlayer.playShuffled).toHaveBeenCalledWith(LIBRARY, songs);
    });

    it("filters by the search, and plays from what's found", async () => {
        await render(<SongsScreen />);
        await fireEvent.changeText(screen.getByPlaceholderText("Search songs, artists, albums"), "other");
        expect(screen.getByText("1 song")).toBeOnTheScreen();
        expect(screen.queryByText("Song a")).toBeNull();
        await press("Play");
        expect(fakePlayer.playSource).toHaveBeenCalledWith({ kind: "search", name: "“other”" }, [songs[1]], 0);
    });

    it("says when nothing matches, and can't play nothing", async () => {
        await act(async () => searchFor("zzz"));
        await render(<SongsScreen />);
        expect(screen.getByText("No songs match. Try Online to find it and download it.")).toBeOnTheScreen();
        expect(screen.getByText("0 songs")).toBeOnTheScreen();
        await press("Play");
        await press("Shuffle");
        expect(fakePlayer.playSource).not.toHaveBeenCalled();
        expect(fakePlayer.playShuffled).not.toHaveBeenCalled();
    });

    it.each([
        [{ server: { url: "http://server" } }, "No songs on the server yet. Search Online to add some."],
        [{ server: null }, "No songs in your music folder yet. Search Online to add some."],
    ])("says the library is empty (%j)", async (change, text) => {
        updateSettings(change as never);
        await set(useLibrary, { tracks: [] });
        await render(<SongsScreen />);
        expect(screen.getByText(text)).toBeOnTheScreen();
    });

    it("asks for the music folder before there's one, and scans it once chosen", async () => {
        updateSettings({ musicFolder: null });
        await set(useLibrary, { tracks: [] });
        await render(<SongsScreen />);
        expect(screen.getByText(/Choose the folder with your music/)).toBeOnTheScreen();
        await press("Choose your music folder");
        await act(async () => {});
        expect(pickMusicFolder).toHaveBeenCalled();
        expect(rescanFolder).not.toHaveBeenCalled(); // cancelled

        jest.mocked(pickMusicFolder).mockResolvedValueOnce("/sdcard/Music");
        await press("Choose your music folder");
        await act(async () => {});
        expect(rescanFolder).toHaveBeenCalled();
    });

    it("shows the library's error", async () => {
        await set(useLibrary, { status: "error", error: "Folder gone" });
        await render(<SongsScreen />);
        expect(screen.getByText("Folder gone")).toBeOnTheScreen();
    });

    it("refreshes when pulled down", async () => {
        let finish!: () => void;
        jest.mocked(refreshLibrary).mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)));
        await render(<SongsScreen />);
        // The list's pull-to-refresh control.
        const control = () => screen.container.queryAll(node => node.props.refreshControl !== undefined)[0].props.refreshControl;
        await act(async () => void control().props.onRefresh());
        expect(control().props.refreshing).toBe(true);
        await act(async () => finish());
        expect(control().props.refreshing).toBe(false);
    });

    it("goes back to the top when Songs is tapped again", async () => {
        const dismiss = jest.spyOn(Keyboard, "dismiss");
        await render(<SongsScreen />);
        const scrollToOffset = jest.spyOn(FlatList.prototype, "scrollToOffset").mockImplementation(() => {});
        expect(dismiss).not.toHaveBeenCalled();
        await act(async () => showLibraryTop());
        expect(dismiss).toHaveBeenCalled();
        expect(scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: true });
        scrollToOffset.mockRestore();
    });
});

describe("searching online", () => {
    const online = (query = "") => act(async () => useSearchQuery.setState({ scope: "online", query }));

    it("switches between Library and Online", async () => {
        await render(<SongsScreen />);
        await press("Online");
        expect(screen.getByPlaceholderText("Search for songs to download")).toBeOnTheScreen();
        expect(screen.getByText("toggle:null")).toBeOnTheScreen();
        expect(screen.getByText("status:null")).toBeOnTheScreen();
        expect(screen.getByText("Find songs to add to your library. Tap a cover to hear a preview.")).toBeOnTheScreen();
        await press("toggle:null");
        expect(screen.getByText("toggle:musicbrainz")).toBeOnTheScreen();
        await press("Library");
        expect(screen.getByText("3 songs")).toBeOnTheScreen();
    });

    it("searches on the phone without a server", async () => {
        await online("so");
        await render(<SongsScreen />);
        expect(mockSearch.calls.at(-1)).toEqual(["so", true, null]);
    });

    it("needs the server once one is set, and says when it can't be reached", async () => {
        updateSettings({ server: { url: "http://server" } } as never);
        await online("song");
        await render(<SongsScreen />);
        expect(mockSearch.calls.at(-1)).toEqual(["song", false, null]);
        expect(screen.getByText("Searching online needs the server. It can't be reached right now.")).toBeOnTheScreen();
        await set(useSession, { status: { kind: "online" } });
        expect(mockSearch.calls.at(-1)).toEqual(["song", true, null]);
    });

    it("doesn't search with an empty query", async () => {
        await online("   ");
        await render(<SongsScreen />);
        expect(mockSearch.calls.at(-1)?.[1]).toBe(false);
        expect(screen.getByText(/Find songs to add/)).toBeOnTheScreen();
    });

    it("lists what's found, noting songs already in the library, and plays those", async () => {
        mockSearch.result = { ...mockSearch.result, active: true, results: [onlineTrack("x", { title: "Song a", artistCredit: "Band" }), onlineTrack("y")] };
        await online("song");
        await render(<SongsScreen />);
        expect(screen.getByText("online:Song a (have a)")).toBeOnTheScreen();
        expect(screen.getByText("online:Found y")).toBeOnTheScreen();
        await press("online:Song a (have a)");
        expect(fakePlayer.playSource).toHaveBeenCalledWith({ kind: "search", name: "“song”" }, [songs[0]], 0);
    });

    it("shows nothing while waiting, then says nothing was found", async () => {
        mockSearch.result = { ...mockSearch.result, active: true, pending: true };
        await online("song");
        await render(<SongsScreen />);
        expect(screen.queryByText("Nothing found.")).toBeNull();
        expect(screen.queryByText(/Find songs to add/)).toBeNull();
        mockSearch.result = { ...mockSearch.result, pending: false };
        await online("songs");
        expect(screen.getByText("Nothing found.")).toBeOnTheScreen();
    });

    it("shows the error, and tries again when it's tapped", async () => {
        mockSearch.result = { ...mockSearch.result, active: true, error: "Deezer is down." };
        await online("song");
        await render(<SongsScreen />);
        expect(screen.queryByText("Nothing found.")).toBeNull();
        await press("Deezer is down. Tap to try again.");
        expect(mockSearch.result.retry).toHaveBeenCalled();
    });

    it("doesn't show the library's error while online", async () => {
        await set(useLibrary, { status: "error", error: "Folder gone" });
        await online();
        await render(<SongsScreen />);
        expect(screen.queryByText("Folder gone")).toBeNull();
    });
});
