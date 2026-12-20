// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("expo-router", () => ({ router: { push: jest.fn() } }));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
jest.mock("../ui/Cover", () => ({ Cover: ({ trackId }: { trackId: string | null }) => mockElement("Text", null, `cover:${trackId}`) }));
jest.mock("../library/collections-store", () => ({
    useCollections: mockStore({ playlists: [], likedTracks: [], pending: 0 }),
    createPlaylist: jest.fn(async () => null),
}));
jest.mock("../offline/downloads", () => ({ LIKED_DOWNLOAD_ID: "liked" }));
jest.mock("../ui/prompt-store", () => ({ promptText: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import PlaylistsScreen from "../app/(tabs)/playlists";
import { createPlaylist, useCollections } from "../library/collections-store";
import { updateSettings } from "../settings";
import { promptText } from "../ui/prompt-store";

const set = (state: object) => act(async () => (useCollections as unknown as { setState: (s: object) => void }).setState(state));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const entries = (...ids: string[]) => ids.map((trackId, i) => ({ entryId: `e${i}`, trackId, addedAt: "x" }));

beforeEach(async () => {
    jest.clearAllMocks();
    updateSettings({ server: null, downloadedPlaylists: [] });
    await set({ playlists: [], likedTracks: [], pending: 0 });
});

it("lists Liked Songs first, then the playlists by name", async () => {
    updateSettings({ downloadedPlaylists: ["p2", "liked"] });
    await set({
        likedTracks: ["a"],
        playlists: [
            { id: "p1", name: "Road", entries: entries("b", "c") },
            { id: "p2", name: "Morning", entries: [] },
        ],
    });
    await render(<PlaylistsScreen />);
    const names = screen.getAllByText(/^(Liked Songs|Road|Morning)$/).map(node => node.props.children);
    expect(names).toEqual(["Liked Songs", "Morning", "Road"]);
    expect(screen.getByText("icon:favorite")).toBeOnTheScreen();
    expect(screen.getByText("⤓ 1 song")).toBeOnTheScreen();
    expect(screen.getByText("⤓ 0 songs")).toBeOnTheScreen();
    expect(screen.getByText("2 songs")).toBeOnTheScreen();
    expect(screen.getByText("cover:b")).toBeOnTheScreen();
    expect(screen.getByText("cover:null")).toBeOnTheScreen();
});

it("opens a playlist", async () => {
    await set({ playlists: [{ id: "p1", name: "Road", entries: [] }] });
    await render(<PlaylistsScreen />);
    await press("Road");
    expect(router.push).toHaveBeenCalledWith("/playlist/p1");
    await press("Liked Songs");
    expect(router.push).toHaveBeenCalledWith("/playlist/liked");
});

it("creates a playlist and opens it", async () => {
    await render(<PlaylistsScreen />);
    await press("New playlist");
    const [title, placeholder, initial, submit] = jest.mocked(promptText).mock.calls[0];
    expect([title, placeholder, initial]).toEqual(["New playlist", "Name", ""]);
    await submit("Gym");
    expect(createPlaylist).toHaveBeenCalledWith("Gym");
    expect(router.push).not.toHaveBeenCalled(); // creating failed

    jest.mocked(createPlaylist).mockResolvedValueOnce({ id: "p9" } as never);
    await submit("Gym");
    expect(router.push).toHaveBeenCalledWith("/playlist/p9");
});

it("offers Albums and Artists, and Recently played only with a server", async () => {
    await render(<PlaylistsScreen />);
    expect(screen.queryByLabelText("Recently played")).toBeNull();
    await fireEvent.press(screen.getByLabelText("Albums"));
    expect(router.push).toHaveBeenLastCalledWith("/albums");
    await fireEvent.press(screen.getByLabelText("Artists"));
    expect(router.push).toHaveBeenLastCalledWith("/artists");

    await act(async () => updateSettings({ server: { url: "http://server" } } as never));
    await fireEvent.press(screen.getByLabelText("Recently played"));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: "/playlist/[id]", params: { id: "history" } });
});

it.each([
    [0, null],
    [1, "1 change waiting for the server"],
    [3, "3 changes waiting for the server"],
])("counts changes waiting for the server (%i)", async (pending, text) => {
    await set({ pending });
    await render(<PlaylistsScreen />);
    if (text) expect(screen.getByText(text)).toBeOnTheScreen();
    else expect(screen.queryByText(/waiting for the server/)).toBeNull();
});
