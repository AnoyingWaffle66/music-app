// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

const mockParams = { id: "p1" };
const mockList = { props: null as null | Record<string, unknown> };
jest.mock("expo-router", () => ({
    router: { back: jest.fn() },
    useLocalSearchParams: () => mockParams,
    // The header's buttons, drawn above the screen so a test can press them.
    Stack: {
        Screen: ({ options }: { options: { headerLeft?: () => unknown; headerRight?: () => unknown } }) =>
            mockElement("View", null, options.headerLeft?.() ?? null, options.headerRight?.() ?? null),
    },
}));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
jest.mock("react-native-reorderable-list", () => ({
    __esModule: true,
    default: (props: Record<string, unknown>) => {
        mockList.props = props;
        return mockElement("FlatList", { data: props.data, keyExtractor: props.keyExtractor, renderItem: props.renderItem, ListEmptyComponent: props.ListEmptyComponent });
    },
    reorderItems: (items: unknown[], from: number, to: number) => {
        const copy = [...items];
        const [moved] = copy.splice(from, 1);
        copy.splice(to, 0, moved);
        return copy;
    },
    useReorderableDrag: () => jest.fn(),
}));
jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("../playback/covers", () => ({ ...jest.requireActual("../playback/covers"), useCover: () => null }));
jest.mock("../library/collections-store", () => ({
    useCollections: mockStore({ playlists: [], likedTracks: [] }),
    deletePlaylist: jest.fn(async () => {}),
    renamePlaylist: jest.fn(async () => {}),
    saveLikedEdits: jest.fn(async () => {}),
    savePlaylistEdits: jest.fn(async () => {}),
}));
jest.mock("../library/library-store", () => ({ useLibrary: mockStore({ byId: new Map() }) }));
jest.mock("../offline/downloads", () => ({ LIKED_DOWNLOAD_ID: "liked", toggleDownload: jest.fn(), useOffline: mockStore({ kept: new Set(), progress: null }) }));
jest.mock("../server/history", () => ({ loadHistory: jest.fn(async () => {}), useHistory: mockStore({ plays: [] }) }));
const mockPlayable = { ids: null as Set<string> | null };
jest.mock("../ui/useCanPlay", () => ({ useCanPlay: () => (id: string) => mockPlayable.ids === null || mockPlayable.ids.has(id) }));

import type { Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import { Alert, BackHandler } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { fakePlayer } from "../../test/fake-player";
import CollectionScreen from "../app/playlist/[id]";
import { deletePlaylist, renamePlaylist, saveLikedEdits, savePlaylistEdits, useCollections } from "../library/collections-store";
import { useLibrary } from "../library/library-store";
import { toggleDownload, useOffline } from "../offline/downloads";
import { loadHistory, useHistory } from "../server/history";
import { updateSettings } from "../settings";
import { usePrompt } from "../ui/prompt-store";

const song = (id: string, change: Partial<Track> = {}): Track => ({ id, title: `Song ${id}`, artist: "Band", sourceId: "s", uri: `${id}.m4a`, ...change });
const songs = ["a", "b", "c"].map(id => song(id));
const set = (store: unknown, state: object) => act(async () => (store as { setState: (s: object) => void }).setState(state));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const entries = (...ids: string[]) => ids.map((trackId, i) => ({ entryId: `e${i}`, trackId, addedAt: "x" }));
const playlist = (ids = ["a", "b", "c"]) => ({ id: "p1", name: "Mix", entries: entries(...ids) });

let backHandler: (() => boolean) | null;

beforeEach(() => {
    jest.clearAllMocks();
    fakePlayer.reset();
    mockParams.id = "p1";
    mockPlayable.ids = null;
    mockList.props = null;
    updateSettings({ server: null, peer: false, downloadedPlaylists: [] });
    (useLibrary as unknown as { setState: (s: object) => void }).setState({ byId: new Map(songs.map(s => [s.id, s])) });
    (useCollections as unknown as { setState: (s: object) => void }).setState({ playlists: [playlist()], likedTracks: [] });
    (useOffline as unknown as { setState: (s: object) => void }).setState({ kept: new Set(), progress: null });
    (useHistory as unknown as { setState: (s: object) => void }).setState({ plays: [] });
    backHandler = null;
    jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, handler) => {
        backHandler = handler as () => boolean;
        return { remove: () => void (backHandler = null) };
    });
});
afterEach(() => jest.restoreAllMocks());

const show = (id = "p1") => {
    mockParams.id = id;
    return render(
        <GestureHandlerRootView>
            <CollectionScreen />
        </GestureHandlerRootView>,
    );
};

describe("a playlist", () => {
    it("lists its songs, leaving out ones that aren't in the library", async () => {
        await set(useCollections, { playlists: [playlist(["a", "gone", "c"])] });
        await show();
        expect(screen.getByText("2 songs")).toBeOnTheScreen();
        expect(screen.getByText("Song a")).toBeOnTheScreen();
        expect(screen.getByText("Song c")).toBeOnTheScreen();
        expect(screen.getByPlaceholderText("Search in Mix")).toBeOnTheScreen();
    });

    it("says when it was deleted", async () => {
        await show("nope");
        expect(screen.getByText("This playlist was deleted.")).toBeOnTheScreen();
    });

    it("says how to add songs to an empty one, with nothing to search or edit", async () => {
        await set(useCollections, { playlists: [playlist([])] });
        await show();
        expect(screen.getByText("Add songs with a long press on any song.")).toBeOnTheScreen();
        expect(screen.queryByPlaceholderText("Search in Mix")).toBeNull();
        await press("Edit");
        expect(mockList.props).toBeNull();
    });

    it("plays from a song, from the start, or shuffled", async () => {
        await show();
        const source = { kind: "playlist", id: "p1", name: "Mix" };
        await press("Song b");
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(source, songs, 1);
        await press("Play");
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(source, songs, 0);
        await press("Shuffle");
        expect(fakePlayer.playShuffled).toHaveBeenCalledWith(source, songs);
    });

    it("plays only songs that can play now", async () => {
        mockPlayable.ids = new Set(["c"]);
        await show();
        await press("Song a");
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(expect.anything(), [songs[2]], 0);
        mockPlayable.ids = new Set();
        await press("Play");
        expect(fakePlayer.playSource).toHaveBeenCalledTimes(1);
    });

    it("searches within, playing only what matches", async () => {
        await set(useLibrary, { byId: new Map([...songs, song("d", { title: "Other", artist: "Someone" })].map(s => [s.id, s])) });
        await set(useCollections, { playlists: [playlist(["a", "b", "d"])] });
        await show();
        await fireEvent.changeText(screen.getByPlaceholderText("Search in Mix"), "someone");
        expect(screen.getByText("1 of 3 songs")).toBeOnTheScreen();
        expect(screen.queryByText("Song a")).toBeNull();
        await press("Play");
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(expect.anything(), [expect.objectContaining({ id: "d" })], 0);
        await fireEvent.changeText(screen.getByPlaceholderText("Search in Mix"), "zzz");
        expect(screen.getByText("No songs match.")).toBeOnTheScreen();
    });

    it("renames it from its menu", async () => {
        const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
        await show();
        // The header's menu comes before the rows' own.
        await fireEvent.press(screen.getAllByText("icon:more-vert")[0]);
        expect(alert.mock.calls[0][0]).toBe("Mix");
        const buttons = alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
        await act(async () => buttons.find(b => b.text === "Rename")!.onPress!());
        expect(usePrompt.getState()).toMatchObject({ title: "Rename playlist", value: "Mix" });
        await act(async () => usePrompt.getState().onSubmit!("Road trip"));
        expect(renamePlaylist).toHaveBeenCalledWith("p1", "Road trip");
    });

    it("deletes it from its menu after asking, going back", async () => {
        const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
        await show();
        // The header's menu comes before the rows' own.
        await fireEvent.press(screen.getAllByText("icon:more-vert")[0]);
        const menu = alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
        await act(async () => menu.find(b => b.text === "Delete")!.onPress!());
        expect(alert.mock.calls[1][0]).toBe("Delete “Mix”?");
        expect(deletePlaylist).not.toHaveBeenCalled();
        const confirm = alert.mock.calls[1][2] as { text: string; onPress?: () => void }[];
        await act(async () => confirm.find(b => b.text === "Delete")!.onPress!());
        expect(router.back).toHaveBeenCalled();
        expect(deletePlaylist).toHaveBeenCalledWith("p1");
    });
});

describe("downloading to the phone", () => {
    it("isn't offered when every song is on the phone already", async () => {
        await show();
        expect(screen.queryByText("Download to this phone")).toBeNull();
    });

    it("offers to play without the server or the computer", async () => {
        updateSettings({ server: { host: "h" } as never });
        const { unmount } = await show();
        expect(screen.getByText("Play without the server")).toBeOnTheScreen();
        await fireEvent(screen.getByRole("switch"), "valueChange", true);
        expect(toggleDownload).toHaveBeenCalledWith("p1");
        await unmount();
        updateSettings({ server: null, peer: true });
        await show();
        expect(screen.getByText("Play without your computer")).toBeOnTheScreen();
    });

    it("shows how many songs are on the phone, and a download under way", async () => {
        updateSettings({ server: { host: "h" } as never, downloadedPlaylists: ["p1"] });
        await set(useOffline, { kept: new Set(["a"]), progress: null });
        await show();
        expect(screen.getByText("1 of 3 on this phone")).toBeOnTheScreen();
        expect(screen.getByText("⤓ Band")).toBeOnTheScreen();
        await set(useOffline, { kept: new Set(["a"]), progress: { done: 2, total: 3 } });
        expect(screen.getByText("Downloading 2 of 3…")).toBeOnTheScreen();
    });
});

describe("editing", () => {
    const draft = () => (mockList.props!.data as { track: Track }[]).map(row => row.track.id);
    const reorder = (from: number, to: number) => act(async () => (mockList.props!.onReorder as (e: object) => void)({ from, to }));

    it("reorders and removes songs, saving the playlist's entries", async () => {
        await show();
        await press("Edit");
        expect(draft()).toEqual(["a", "b", "c"]);
        await reorder(2, 0);
        expect(draft()).toEqual(["c", "a", "b"]);
        await fireEvent.press(screen.getAllByText("icon:remove-circle")[1]);
        expect(draft()).toEqual(["c", "b"]);
        await press("Save");
        expect(savePlaylistEdits).toHaveBeenCalledWith("p1", ["e0", "e1", "e2"], ["e2", "e1"]);
        expect(mockList.props!.data).toBeDefined();
        expect(screen.getByText("Edit")).toBeOnTheScreen();
    });

    it("clears the search to edit the whole list", async () => {
        await show();
        await fireEvent.changeText(screen.getByPlaceholderText("Search in Mix"), "zzz");
        await press("Edit");
        expect(draft()).toEqual(["a", "b", "c"]);
        await press("Cancel");
        expect(screen.getByPlaceholderText("Search in Mix").props.value).toBe("");
    });

    it("can't save without a change, and cancels straight away", async () => {
        const alert = jest.spyOn(Alert, "alert");
        await show();
        await press("Edit");
        await press("Save");
        expect(savePlaylistEdits).not.toHaveBeenCalled();
        await press("Cancel");
        expect(alert).not.toHaveBeenCalled();
        expect(screen.getByText("Edit")).toBeOnTheScreen();
    });

    it("says when every song was removed", async () => {
        await show();
        await press("Edit");
        for (let i = 0; i < 3; i++) await fireEvent.press(screen.getAllByText("icon:remove-circle")[0]);
        expect(screen.getByText("Every song removed. Save to empty it.")).toBeOnTheScreen();
    });

    it("asks before discarding changes, from Cancel or back", async () => {
        const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
        await show();
        await press("Edit");
        await reorder(0, 1);
        await press("Cancel");
        expect(alert.mock.calls[0][0]).toBe("Discard changes?");
        expect(backHandler!()).toBe(true);
        expect(alert).toHaveBeenCalledTimes(2);
        const buttons = alert.mock.calls[1][2] as { text: string; onPress?: () => void }[];
        await act(async () => buttons.find(b => b.text === "Discard")!.onPress!());
        expect(screen.getByText("Edit")).toBeOnTheScreen();
        expect(savePlaylistEdits).not.toHaveBeenCalled();
        // Not editing: back does what it always does.
        expect(backHandler).toBeNull();
    });
});

describe("Liked Songs", () => {
    beforeEach(() => (useCollections as unknown as { setState: (s: object) => void }).setState({ likedTracks: [{ trackId: "b" }, { trackId: "a" }] }));

    it("lists the liked songs and plays them as Liked Songs", async () => {
        await show("liked");
        expect(screen.getByText("2 songs")).toBeOnTheScreen();
        // Only the rows' menus: Liked Songs can't be renamed or deleted.
        expect(screen.getAllByText("icon:more-vert")).toHaveLength(2);
        await press("Play");
        expect(fakePlayer.playSource).toHaveBeenCalledWith({ kind: "liked", name: "Liked Songs" }, [songs[1], songs[0]], 0);
    });

    it("says where liked songs show up when there are none", async () => {
        await set(useCollections, { likedTracks: [] });
        await show("liked");
        expect(screen.getByText("Songs you like show up here.")).toBeOnTheScreen();
    });

    it("saves edits as liked songs", async () => {
        await show("liked");
        await press("Edit");
        await fireEvent.press(screen.getAllByText("icon:remove-circle")[0]);
        await press("Save");
        expect(saveLikedEdits).toHaveBeenCalledWith(["b", "a"], ["a"]);
    });
});

describe("Recently played", () => {
    it("loads the history and lists it, a song played several times in a row once", async () => {
        await set(useHistory, { plays: [{ trackId: "a", playedAt: 3 }, { trackId: "a", playedAt: 2 }, { trackId: "b", playedAt: 1 }, { trackId: "a", playedAt: 0 }] });
        await show("history");
        expect(loadHistory).toHaveBeenCalled();
        expect(screen.getByText("3 songs")).toBeOnTheScreen();
        expect(screen.queryByText("Edit")).toBeNull();
        updateSettings({ server: { host: "h" } as never });
        expect(screen.queryByText("Download to this phone")).toBeNull();
        await press("Shuffle");
        expect(fakePlayer.playShuffled).toHaveBeenCalledWith({ kind: "history", name: "Recently played" }, [songs[0], songs[1], songs[0]]);
    });

    it("says when nothing was played yet", async () => {
        await show("history");
        expect(screen.getByText("Nothing played yet.")).toBeOnTheScreen();
    });
});
