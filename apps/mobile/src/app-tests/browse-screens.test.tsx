// Screens live in src/app, where every file is a route; their tests live here.
// Albums, Artists and their pages, over the real grouping of a fake library.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

const mockParams = { key: "" };
const mockScreen = { options: null as null | Record<string, unknown> };
jest.mock("expo-router", () => ({
    router: { push: jest.fn() },
    useLocalSearchParams: () => mockParams,
    Stack: {
        Screen: ({ options }: { options: Record<string, unknown> }) => {
            mockScreen.options = options;
            return null;
        },
    },
}));
jest.mock("../library/library-store", () => ({ useLibrary: mockStore({ tracks: [] }) }));
jest.mock("../ui/Cover", () => ({ Cover: ({ trackId, size }: { trackId?: string; size: number }) => mockElement("Text", null, `cover:${trackId}:${size}`) }));
jest.mock("../ui/FastScroll", () => ({ useFastScroll: () => ({ listProps: {}, overlay: null }) }));
// The song list: its header, then the songs' titles.
const mockSongList = { props: null as null | Record<string, unknown> };
jest.mock("../ui/SongList", () => ({
    SongList: (props: { tracks: { title: string }[]; header: unknown }) => {
        mockSongList.props = props;
        return mockElement("View", null, props.header || null, ...props.tracks.map(track => mockElement("Text", { key: track.title }, `song:${track.title}`)));
    },
}));

import type { Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import AlbumScreen from "../app/album/[key]";
import AlbumsScreen from "../app/albums";
import ArtistScreen from "../app/artist/[key]";
import ArtistsScreen from "../app/artists";
import { useLibrary } from "../library/library-store";

const song = (id: string, change: Partial<Track> = {}): Track => ({ id, title: `Song ${id}`, sourceId: "s", uri: `${id}.m4a`, ...change });
const LIBRARY = [
    song("a1", { artist: "Band", album: "Debut", year: 2001, trackNumber: 2, duration: 100 }),
    song("a2", { artist: "Band", album: "Debut", trackNumber: 1, duration: 80 }),
    song("b1", { artist: "Band feat. Singer", album: "Later", year: 2010, duration: 200 }),
    song("c1", { artist: "Other", album: "Mixtape" }),
    song("c2", { artist: "Band", album: "Mixtape" }),
    song("d1", { album: "Nameless" }),
    song("e1", { artist: "Singer" }),
    song("f1", { artist: "Loner", album: "Single" }),
];
const setLibrary = (tracks: Track[]) => act(async () => (useLibrary as unknown as { setState: (s: object) => void }).setState({ tracks }));
const press = (text: string) => fireEvent.press(screen.getByText(text));

beforeEach(async () => {
    jest.clearAllMocks();
    mockScreen.options = null;
    mockSongList.props = null;
    await setLibrary(LIBRARY);
});

describe("Albums", () => {
    it("shows every album as a tile, by name, sized to two columns", async () => {
        await render(<AlbumsScreen />);
        expect(screen.getByPlaceholderText("Filter 5 albums")).toBeOnTheScreen();
        const names = screen.getAllByText(/^(Debut|Later|Mixtape|Nameless|Single)$/).map(node => node.props.children);
        expect(names).toEqual(["Debut", "Later", "Mixtape", "Nameless", "Single"]);
        expect(screen.getByText("Various artists")).toBeOnTheScreen();
        // 750 wide (the test window) less padding and the gap, halved.
        expect(screen.getByText("cover:a2:352")).toBeOnTheScreen();
    });

    it("filters by album and artist, and opens an album", async () => {
        await render(<AlbumsScreen />);
        await fireEvent.changeText(screen.getByPlaceholderText("Filter 5 albums"), "loner");
        expect(screen.getByText("Single")).toBeOnTheScreen();
        expect(screen.queryByText("Debut")).toBeNull();
        await press("Single");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/album/[key]", params: { key: "single" } });
        await fireEvent.changeText(screen.getByPlaceholderText("Filter 5 albums"), "zzz");
        expect(screen.getByText("No albums match.")).toBeOnTheScreen();
    });

    it("says when no song has an album", async () => {
        await setLibrary([song("e1")]);
        await render(<AlbumsScreen />);
        expect(screen.getByText("No songs have an album yet.")).toBeOnTheScreen();
    });
});

describe("Artists", () => {
    it("lists every artist with their songs and albums", async () => {
        await render(<ArtistsScreen />);
        expect(screen.getByPlaceholderText("Filter 4 artists")).toBeOnTheScreen();
        expect(screen.getByText("Band")).toBeOnTheScreen();
        expect(screen.getByText("4 songs · 3 albums")).toBeOnTheScreen();
        expect(screen.getByText("2 songs · 1 album")).toBeOnTheScreen(); // Singer
        expect(screen.getAllByText("1 song · 1 album")).toHaveLength(2); // Other, Loner
    });

    it("leaves out albums for an artist with none", async () => {
        await setLibrary([song("e1", { artist: "Singer" })]);
        await render(<ArtistsScreen />);
        expect(screen.getByText("1 song")).toBeOnTheScreen();
    });

    it("filters, and opens an artist", async () => {
        await render(<ArtistsScreen />);
        await fireEvent.changeText(screen.getByPlaceholderText("Filter 4 artists"), "sing");
        expect(screen.queryByText("Band")).toBeNull();
        await press("Singer");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/artist/[key]", params: { key: "singer" } });
        await fireEvent.changeText(screen.getByPlaceholderText("Filter 4 artists"), "zzz");
        expect(screen.getByText("No artists match.")).toBeOnTheScreen();
    });

    it("says when no song has an artist", async () => {
        await setLibrary([song("d1")]);
        await render(<ArtistsScreen />);
        expect(screen.getByText("No songs have an artist yet.")).toBeOnTheScreen();
    });
});

describe("an artist", () => {
    it("shows their albums, newest first, then their songs", async () => {
        mockParams.key = "band";
        await render(<ArtistScreen />);
        expect(mockScreen.options).toEqual({ title: "Band" });
        expect(mockSongList.props!.source).toEqual({ kind: "search", name: "“Band”" });
        const albums = screen.getAllByText(/^(Debut|Later|Mixtape)$/).map(node => node.props.children);
        expect(albums).toEqual(["Later", "Debut", "Mixtape"]);
        expect(screen.getByText("2010")).toBeOnTheScreen();
        expect(screen.getByText("2001")).toBeOnTheScreen();
        expect(screen.getByText("cover:a2:132")).toBeOnTheScreen();
        expect(screen.getAllByText(/^song:/).map(node => node.props.children)).toEqual(["song:Song a2", "song:Song a1", "song:Song b1", "song:Song c2"]);
        await press("Later");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/album/[key]", params: { key: "later" } });
    });

    it("leaves out the albums for an artist with none", async () => {
        mockParams.key = "singer";
        await setLibrary([song("e1", { artist: "Singer" })]);
        await render(<ArtistScreen />);
        expect(screen.queryByText("Albums")).toBeNull();
        expect(screen.getByText("song:Song e1")).toBeOnTheScreen();
    });

    it("says when the artist's songs are gone", async () => {
        mockParams.key = "nobody";
        await render(<ArtistScreen />);
        expect(screen.getByText("No songs by this artist are in the library.")).toBeOnTheScreen();
        expect(mockScreen.options).toEqual({ title: "" });
    });
});

describe("an album", () => {
    it("shows its cover, artist, year and length, then its songs in order", async () => {
        mockParams.key = "debut";
        await render(<AlbumScreen />);
        expect(screen.getByText("Debut")).toBeOnTheScreen();
        expect(screen.getByText("2001 · 3:00")).toBeOnTheScreen();
        expect(screen.getByText("cover:a2:280")).toBeOnTheScreen(); // at most 280
        expect(screen.getAllByText(/^song:/).map(node => node.props.children)).toEqual(["song:Song a2", "song:Song a1"]);
        expect(mockSongList.props!.source).toEqual({ kind: "search", name: "“Debut”" });
        await press("Band");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/artist/[key]", params: { key: "band" } });
    });

    it.each([
        ["mixtape", "Various artists"],
        ["nameless", "Unknown artist"],
    ])("can't open the artist of %s", async (key, artist) => {
        mockParams.key = key;
        await render(<AlbumScreen />);
        expect(screen.getByText(artist)).toBeOnTheScreen();
        await press(artist);
        expect(router.push).not.toHaveBeenCalled();
        expect(screen.getByText("", { exact: true })).toBeOnTheScreen(); // no year, no length
    });

    it("says when the album's songs are gone", async () => {
        mockParams.key = "nothing";
        await render(<AlbumScreen />);
        expect(screen.getByText("No songs from this album are in the library.")).toBeOnTheScreen();
        expect(mockScreen.options).toEqual({ title: "" });
    });
});
