// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("expo-router", () => ({
    router: { navigate: jest.fn() },
    useFocusEffect: (effect: () => void) => jest.requireActual("react").useEffect(effect, [effect]),
}));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
jest.mock("../library/deleted-songs", () => ({
    SERVER_TRASH_DAYS: 30,
    useDeletedSongs: mockStore({ songs: [], loaded: false, busy: new Set() }),
    loadDeletedSongs: jest.fn(async () => {}),
    restoreSong: jest.fn(async () => {}),
    forgetSong: jest.fn(async () => {}),
}));

import type { ServerDeletedSong } from "@music/api-client";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import { Alert, type AlertButton } from "react-native";
import DeletedSongsScreen from "../app/deleted";
import { forgetSong, loadDeletedSongs, restoreSong, useDeletedSongs } from "../library/deleted-songs";
import { updateSettings } from "../settings";
import { useSearchQuery } from "../ui/search-query";

const set = (state: object) => act(async () => (useDeletedSongs as unknown as { setState: (s: object) => void }).setState(state));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const spinners = () => screen.container.queryAll(node => node.type === "ActivityIndicator");
const DELETED_AT = "2026-12-01T10:00:00Z";
const WHEN = new Date(DELETED_AT).toLocaleDateString();
const deleted = (id: string, change: Partial<ServerDeletedSong> = {}): ServerDeletedSong =>
    ({ id, title: `Song ${id}`, artist: "Band", sourceId: "s", uri: `${id}.m4a`, deletedAt: DELETED_AT, inTrash: true, ...change }) as ServerDeletedSong;

beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    updateSettings({ server: null });
    useSearchQuery.setState({ query: "", scope: "library" });
    await set({ songs: [], loaded: true, busy: new Set() });
});
afterEach(() => jest.restoreAllMocks());

it("spins until loaded, loading on opening", async () => {
    await set({ loaded: false });
    await render(<DeletedSongsScreen />);
    expect(loadDeletedSongs).toHaveBeenCalled();
    expect(spinners()).toHaveLength(1);
    await set({ loaded: true });
    expect(screen.getByText("No deleted songs.")).toBeOnTheScreen();
});

it.each([
    [null, "Android’s"],
    [{ url: "http://server" }, "the server’s"],
])("says whose trash the songs are in (server %j)", async (server, whose) => {
    updateSettings({ server } as never);
    await render(<DeletedSongsScreen />);
    expect(screen.getByText(new RegExp(`stay in ${whose} trash for 30 days`))).toBeOnTheScreen();
});

it("lists the deleted songs, and restores one still in the trash", async () => {
    await set({ songs: [deleted("a"), deleted("b", { inTrash: false, artist: undefined })] });
    await render(<DeletedSongsScreen />);
    expect(screen.getByText(`Band · deleted ${WHEN}`)).toBeOnTheScreen();
    expect(screen.getByText(`deleted ${WHEN} · no longer in the trash`)).toBeOnTheScreen();
    expect(screen.getAllByText("icon:restore")).toHaveLength(1);
    await press("icon:restore");
    expect(restoreSong).toHaveBeenCalledWith(deleted("a"));
});

it("finds a song no longer in the trash online", async () => {
    await set({ songs: [deleted("a", { inTrash: false })] });
    await render(<DeletedSongsScreen />);
    await press("icon:travel-explore");
    expect(useSearchQuery.getState()).toMatchObject({ query: "Band Song a", scope: "online" });
    expect(router.navigate).toHaveBeenCalledWith("/");
});

it("searches by title alone when the artist isn't known", async () => {
    await set({ songs: [deleted("a", { inTrash: false, artist: undefined })] });
    await render(<DeletedSongsScreen />);
    await press("icon:travel-explore");
    expect(useSearchQuery.getState().query).toBe("Song a");
});

it.each([
    [null, "It's taken off this list. Android empties its trash itself."],
    [{ url: "http://server" }, "It's taken off this list and out of the server's trash. This can't be undone."],
])("forgets a song once confirmed (server %j)", async (server, message) => {
    updateSettings({ server } as never);
    await set({ songs: [deleted("a")] });
    await render(<DeletedSongsScreen />);
    await press("icon:delete-forever");
    const [title, body, buttons] = jest.mocked(Alert.alert).mock.lastCall!;
    expect([title, body]).toEqual(["Forget “Song a”?", message]);
    expect(forgetSong).not.toHaveBeenCalled();
    await act(async () => (buttons as AlertButton[]).find(button => button.text === "Forget")!.onPress!());
    expect(forgetSong).toHaveBeenCalledWith(deleted("a"));
});

it("spins in place of the buttons while a song is busy", async () => {
    await set({ songs: [deleted("a"), deleted("b")], busy: new Set(["a"]) });
    await render(<DeletedSongsScreen />);
    expect(spinners()).toHaveLength(1);
    expect(screen.getAllByText("icon:restore")).toHaveLength(1);
});
