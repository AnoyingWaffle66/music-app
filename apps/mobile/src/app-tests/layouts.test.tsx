// Screens live in src/app, where every file is a route; their tests live here.
// The navigators are stand-ins that draw what the layouts hand them.
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

type ScreenProps = { name: string; options?: Record<string, unknown>; listeners?: (args: { navigation: unknown }) => Record<string, () => void> };
const mockScreens: ScreenProps[] = [];
const mockNavigator = { props: null as null | Record<string, unknown> };
const mockTheme = { value: null as unknown };
function mockScreen(props: ScreenProps) {
    mockScreens.push(props);
    return null;
}
function mockNavigatorFor(render: (props: Record<string, unknown>) => unknown) {
    const Navigator = (props: Record<string, unknown>) => {
        mockNavigator.props = props;
        return render(props);
    };
    Navigator.Screen = mockScreen;
    return Navigator;
}
jest.mock("expo-router/tabs", () => ({
    // The tab bar, then the scene's layout around a stand-in scene, then the screens.
    Tabs: mockNavigatorFor(props =>
        mockElement(
            "View",
            null,
            (props.tabBar as (...args: unknown[]) => unknown)({ state: "tab-bar-props" }),
            (props.screenLayout as (...args: unknown[]) => unknown)({ children: mockElement("Text", null, "scene") }),
            props.children,
        ),
    ),
    BottomTabBar: ({ state }: { state: string }) => mockElement("Text", null, `bottom-tabs:${state}`),
}));
jest.mock("expo-router", () => ({
    router: { push: jest.fn() },
    DarkTheme: { dark: true, colors: { notification: "red", background: "black" } },
    ThemeProvider: ({ value, children }: { value: object; children: unknown }) => {
        mockTheme.value = value;
        return children;
    },
    Stack: mockNavigatorFor(props => mockElement("View", null, props.children)),
}));
jest.mock("@expo/vector-icons", () => {
    const MaterialIcons = ({ name, color, size }: { name: string; color: string; size: number }) => mockElement("Text", null, `icon:${name}:${color}:${size}`);
    MaterialIcons.glyphMap = {};
    return { MaterialIcons };
});
jest.mock("expo-status-bar", () => ({ StatusBar: () => null }));
jest.mock("../ui/MiniPlayer", () => ({ MiniPlayer: () => mockElement("Text", null, "mini-player") }));
jest.mock("../ui/ConnectionBanner", () => ({ ConnectionBanner: () => mockElement("Text", null, "connection-banner") }));
jest.mock("../ui/TrackSheet", () => ({ TrackSheet: () => mockElement("Text", null, "track-sheet") }));
jest.mock("../ui/Prompt", () => ({ Prompt: () => mockElement("Text", null, "prompt") }));
jest.mock("../ui/Toast", () => ({ Toast: () => mockElement("Text", null, "toast") }));
const mockStop = jest.fn();
jest.mock("../app-start", () => ({ startApp: jest.fn(() => mockStop) }));
const mockDownloads = { count: 0 };
jest.mock("../online/download-store", () => ({ useActiveDownloadCount: () => mockDownloads.count }));
jest.mock("../ui/search-query", () => ({ showLibraryTop: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import { startApp } from "../app-start";
import RootLayout from "../app/_layout";
import TabsLayout from "../app/(tabs)/_layout";
import { updateSettings } from "../settings";
import { colors } from "../ui/theme";
import { showLibraryTop } from "../ui/search-query";

const screenNamed = (name: string) => mockScreens.filter(entry => entry.name === name).at(-1)!;
const options = (name: string) => screenNamed(name).options as Record<string, (props?: object) => unknown> & Record<string, unknown>;

beforeEach(() => {
    jest.clearAllMocks();
    mockScreens.length = 0;
    mockNavigator.props = null;
    mockDownloads.count = 0;
    updateSettings({ server: null });
});

describe("the tabs", () => {
    it("draws the mini player above the tab bar, and the connection banner above each tab", async () => {
        await render(<TabsLayout />);
        const texts = screen.getAllByText(/^(mini-player|bottom-tabs:.*|connection-banner|scene)$/).map(node => node.props.children);
        expect(texts).toEqual(["mini-player", "bottom-tabs:tab-bar-props", "connection-banner", "scene"]);
    });

    it("has Songs, Playlists and Settings, and Devices only with a server", async () => {
        await render(<TabsLayout />);
        expect(mockScreens.map(entry => [entry.name, entry.options?.title])).toEqual([
            ["index", "Songs"],
            ["playlists", "Playlists"],
            ["devices", "Devices"],
            ["settings", "Settings"],
        ]);
        expect(options("devices").href).toBeNull();
        await act(async () => updateSettings({ server: { url: "http://server" } } as never));
        expect(options("devices").href).toBeUndefined();
    });

    it.each([
        ["index", "library-music"],
        ["playlists", "queue-music"],
        ["devices", "devices"],
        ["settings", "settings"],
    ])("gives the %s tab its icon", async (name, icon) => {
        await render(<TabsLayout />);
        await render(options(name).tabBarIcon({ color: "white", size: 24, focused: true }) as never);
        expect(screen.getByText(`icon:${icon}:white:24`)).toBeOnTheScreen();
    });

    it("draws an icon with no color faintly", async () => {
        await render(<TabsLayout />);
        await render(options("index").tabBarIcon({ color: undefined, size: 20 }) as never);
        expect(screen.getByText(`icon:library-music:${colors.faint}:20`)).toBeOnTheScreen();
    });

    it("goes back to the top of Songs when it's tapped while open", async () => {
        await render(<TabsLayout />);
        let focused = false;
        const listeners = screenNamed("index").listeners!({ navigation: { isFocused: () => focused } });
        listeners.tabPress();
        expect(showLibraryTop).not.toHaveBeenCalled();
        focused = true;
        listeners.tabPress();
        expect(showLibraryTop).toHaveBeenCalled();
    });

    it("opens Downloads from the Songs header, with a badge counting what's running", async () => {
        await render(<TabsLayout />);
        await render(options("index").headerRight() as never);
        expect(screen.getByText(/^icon:file-download/)).toBeOnTheScreen();
        expect(screen.queryByText("3")).toBeNull();
        await fireEvent.press(screen.getByText(/^icon:file-download/));
        expect(router.push).toHaveBeenCalledWith("/downloads");

        mockDownloads.count = 3;
        await render(options("index").headerRight() as never);
        expect(screen.getByText("3")).toBeOnTheScreen();
    });
});

describe("the root", () => {
    it("starts the app, and stops it on leaving", async () => {
        await render(<RootLayout />);
        expect(startApp).toHaveBeenCalledTimes(1);
        expect(mockStop).not.toHaveBeenCalled();
        await screen.unmount();
        expect(mockStop).toHaveBeenCalled();
    });

    it("draws the sheet, prompt and toast over every screen", async () => {
        await render(<RootLayout />);
        expect(screen.getByText("track-sheet")).toBeOnTheScreen();
        expect(screen.getByText("prompt")).toBeOnTheScreen();
        expect(screen.getByText("toast")).toBeOnTheScreen();
    });

    it("uses the app's colors over the dark theme", async () => {
        await render(<RootLayout />);
        expect(mockTheme.value).toEqual({
            dark: true,
            colors: { notification: "red", background: colors.background, card: colors.background, primary: colors.accent, text: colors.text, border: colors.border },
        });
    });

    it("titles each screen, and opens the player over the one behind it", async () => {
        await render(<RootLayout />);
        expect(Object.fromEntries(mockScreens.map(entry => [entry.name, entry.options?.title]))).toEqual({
            "(tabs)": undefined,
            "playlist/[id]": "",
            downloads: "Downloads",
            albums: "Albums",
            artists: "Artists",
            "album/[key]": "",
            "artist/[key]": "",
            deleted: "Deleted songs",
            spotify: "Import from Spotify",
            player: undefined,
            setup: "Join a server",
            peer: "Sync devices",
        });
        expect(options("(tabs)").headerShown).toBe(false);
        expect(options("player")).toMatchObject({ presentation: "transparentModal", headerShown: false });
    });
});
