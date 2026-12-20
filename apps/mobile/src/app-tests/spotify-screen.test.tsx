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
    router: { push: jest.fn() },
    useFocusEffect: (effect: () => void) => jest.requireActual("react").useEffect(effect, [effect]),
}));
jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
jest.mock("../spotify/spotify-api", () => ({
    SPOTIFY_DASHBOARD_URL: "https://developer.spotify.com/dashboard",
    SPOTIFY_REDIRECT_URI: "http://127.0.0.1:43821/callback",
    describeSpotifyError: (error: unknown) => `described: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
    spotifyStatus: jest.fn(),
    spotifyLibrary: jest.fn(),
    spotifyConnect: jest.fn(async () => {}),
    spotifyCancelConnect: jest.fn(async () => {}),
    spotifyDisconnect: jest.fn(async () => {}),
    spotifyOnServer: jest.fn(() => false),
}));
jest.mock("../spotify/import-store", () => ({
    useImports: mockStore({ items: {}, fetching: null }),
    cancelAll: jest.fn(async () => {}),
    clearFinished: jest.fn(async () => {}),
    importFromSpotify: jest.fn(async () => ({ inLibrary: 2, queued: 5 })),
    loadImports: jest.fn(async () => {}),
    retryItem: jest.fn(async () => {}),
    skipItem: jest.fn(async () => {}),
}));
const mockSheet = { item: undefined as unknown, onClose: null as null | (() => void) };
jest.mock("../online/MatchSheet", () => ({
    MatchSheet: ({ item, onClose }: { item: unknown; onClose: () => void }) => {
        mockSheet.item = item;
        mockSheet.onClose = onClose;
        return null;
    },
}));
jest.mock("../ui/toast-store", () => ({ notify: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { Linking } from "react-native";
import SpotifyScreen from "../app/spotify";
import { settings, updateSettings } from "../settings";
import { cancelAll, clearFinished, importFromSpotify, loadImports, retryItem, skipItem, useImports } from "../spotify/import-store";
import { spotifyCancelConnect, spotifyConnect, spotifyDisconnect, spotifyLibrary, spotifyOnServer, spotifyStatus } from "../spotify/spotify-api";
import { notify } from "../ui/toast-store";

const flush = () => act(async () => {});
const press = (text: string) => fireEvent.press(screen.getByText(text));
const status = jest.mocked(spotifyStatus);
const library = jest.mocked(spotifyLibrary);
const LIBRARY = {
    likedCount: 120,
    playlists: [
        { id: "p1", name: "Mix", trackCount: 30, ownerName: "me", importable: true },
        { id: "p2", name: "Road", trackCount: null, ownerName: null, importable: true },
        { id: "p3", name: "Top 50", trackCount: 50, ownerName: "Spotify", importable: false },
    ],
};
const item = (id: string, itemStatus: string, change: object = {}) => ({
    spotify: { spotifyId: id, title: `Song ${id}`, artists: ["Band", "Friend"], album: null, durationMs: 1, isrc: null, addedAt: null },
    status: itemStatus,
    online: null,
    error: null,
    ...change,
});

beforeEach(() => {
    jest.clearAllMocks();
    updateSettings({ spotifyClientId: null });
    status.mockResolvedValue({ connected: true, clientId: "cid", user: { id: "josh", displayName: "Josh" } } as never);
    library.mockResolvedValue(LIBRARY as never);
    jest.mocked(spotifyOnServer).mockReturnValue(false);
    (useImports as unknown as { setState: (s: object) => void }).setState({ items: {}, fetching: null });
});
afterEach(() => jest.restoreAllMocks());

const show = async () => {
    await render(<SpotifyScreen />);
    await flush();
};

describe("connecting", () => {
    beforeEach(() => status.mockResolvedValue({ connected: false, clientId: null } as never));

    it("explains what's needed, copies the redirect URI and opens the dashboard", async () => {
        const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true as never);
        await show();
        expect(screen.getByText(/through an app of your own/)).toBeOnTheScreen();
        await press("http://127.0.0.1:43821/callback");
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith("http://127.0.0.1:43821/callback");
        expect(notify).toHaveBeenCalledWith("Copied");
        await press("Open the Spotify dashboard");
        expect(open).toHaveBeenCalledWith("https://developer.spotify.com/dashboard");
        expect(screen.queryByText(/handed to your server/)).toBeNull();
    });

    it("starts from a saved Client ID, or the one the server knows", async () => {
        status.mockResolvedValue({ connected: false, clientId: "server-id" } as never);
        const { unmount } = await render(<SpotifyScreen />);
        await flush();
        expect(screen.getByPlaceholderText("From your Spotify app's settings").props.value).toBe("server-id");
        await unmount();
        updateSettings({ spotifyClientId: "saved-id" });
        await show();
        expect(screen.getByPlaceholderText("From your Spotify app's settings").props.value).toBe("saved-id");
    });

    it("connects with the Client ID typed, saving it, then shows the library", async () => {
        await show();
        await press("Connect Spotify");
        expect(spotifyConnect).not.toHaveBeenCalled();
        await fireEvent.changeText(screen.getByPlaceholderText("From your Spotify app's settings"), "  my-id  ");
        status.mockResolvedValue({ connected: true, clientId: "my-id", user: null } as never);
        await press("Connect Spotify");
        await flush();
        expect(spotifyConnect).toHaveBeenCalledWith("my-id");
        expect(settings().spotifyClientId).toBe("my-id");
        expect(screen.getByText(/Signed in to Spotify as you\./)).toBeOnTheScreen();
    });

    /** Starts connecting; returns a function that lets Spotify answer. */
    async function startConnecting() {
        let finish!: (value?: unknown) => void;
        jest.mocked(spotifyConnect).mockImplementationOnce(() => new Promise(resolve => (finish = resolve)) as never);
        await show();
        await fireEvent.changeText(screen.getByPlaceholderText("From your Spotify app's settings"), "id");
        await press("Connect Spotify");
        return () => act(async () => finish());
    }

    it("spins while waiting for Spotify, and can be cancelled", async () => {
        const answer = await startConnecting();
        expect(screen.container.queryAll(node => node.type === "ActivityIndicator")).toHaveLength(1);
        await press("Cancel");
        expect(spotifyCancelConnect).toHaveBeenCalled();
        await answer();
        expect(screen.queryByText("Cancel")).toBeNull();
    });

    // Known issue: see docs/test-findings.md ("Waiting for Spotify…" never shows).
    it.failing("says it's waiting for Spotify", async () => {
        const answer = await startConnecting();
        expect(screen.getByText("Waiting for Spotify…")).toBeOnTheScreen();
        await answer();
    });

    it("says why connecting failed, but not when it was cancelled", async () => {
        await show();
        await fireEvent.changeText(screen.getByPlaceholderText("From your Spotify app's settings"), "id");
        jest.mocked(spotifyConnect).mockRejectedValueOnce({ kind: "cancelled" });
        await press("Connect Spotify");
        await flush();
        expect(screen.queryByText(/described/)).toBeNull();
        jest.mocked(spotifyConnect).mockRejectedValueOnce(new Error("bad client"));
        await press("Connect Spotify");
        await flush();
        expect(screen.getByText("described: bad client")).toBeOnTheScreen();
    });

    it("says the login goes to the server in server mode", async () => {
        jest.mocked(spotifyOnServer).mockReturnValue(true);
        await show();
        expect(screen.getByText(/handed to your server/)).toBeOnTheScreen();
    });
});

describe("loading", () => {
    it("spins while loading, then loads the imports too", async () => {
        status.mockReturnValue(new Promise(() => {}) as never);
        await render(<SpotifyScreen />);
        expect(screen.container.queryAll(node => node.type === "ActivityIndicator")).toHaveLength(1);
        expect(loadImports).toHaveBeenCalled();
    });

    it("says what went wrong, and tries again", async () => {
        status.mockRejectedValueOnce(new Error("offline"));
        await show();
        expect(screen.getByText("described: offline")).toBeOnTheScreen();
        await press("Try again");
        await flush();
        expect(screen.getByText("Liked Songs")).toBeOnTheScreen();
    });
});

describe("choosing what to import", () => {
    it("shows who's signed in, and where songs go", async () => {
        await show();
        expect(screen.getByText(/Signed in to Spotify as Josh\./)).toBeOnTheScreen();
        expect(screen.getByText(/into this phone's music folder/)).toBeOnTheScreen();
        await press("Go to downloads");
        expect(router.push).toHaveBeenCalledWith("/downloads");
    });

    it("names the user by id without a display name, and says the server downloads in server mode", async () => {
        status.mockResolvedValue({ connected: true, clientId: "c", user: { id: "josh99", displayName: null } } as never);
        jest.mocked(spotifyOnServer).mockReturnValue(true);
        await show();
        expect(screen.getByText(/Signed in to Spotify as josh99\./)).toBeOnTheScreen();
        expect(screen.getByText(/by the server/)).toBeOnTheScreen();
    });

    it("lists Liked Songs and the playlists, saying which can't be imported", async () => {
        await show();
        expect(screen.getByText("120 songs")).toBeOnTheScreen();
        expect(screen.getByText("30 songs · me")).toBeOnTheScreen();
        expect(screen.getByText("Spotify only shares playlists you own or collaborate on")).toBeOnTheScreen();
        expect(screen.getAllByText("icon:check-box-outline-blank")).toHaveLength(4);
    });

    it("imports what's chosen, saying what happened", async () => {
        await show();
        await press("Import");
        expect(importFromSpotify).not.toHaveBeenCalled();
        await press("Liked Songs");
        await press("Mix");
        await press("Road");
        await press("Road");
        // Not importable: can't be chosen.
        await press("Top 50");
        expect(screen.getAllByText("icon:check-box")).toHaveLength(2);
        await press("Import");
        await flush();
        expect(importFromSpotify).toHaveBeenCalledWith({ liked: true, playlists: [LIBRARY.playlists[0]] });
        expect(notify).toHaveBeenCalledWith("2 already in your library; 5 to download.");
        // Chosen again from scratch.
        expect(screen.queryAllByText("icon:check-box")).toHaveLength(0);
    });

    it("says why an import couldn't start", async () => {
        jest.mocked(importFromSpotify).mockRejectedValueOnce(new Error("no folder"));
        await show();
        await press("Liked Songs");
        await press("Import");
        await flush();
        expect(notify).toHaveBeenCalledWith("Couldn't start the import: described: no folder");
        expect(screen.getAllByText("icon:check-box")).toHaveLength(1);
    });

    it("disconnects, even when that fails", async () => {
        await show();
        status.mockResolvedValue({ connected: false, clientId: null } as never);
        jest.mocked(spotifyDisconnect).mockRejectedValueOnce(new Error("x"));
        await press("Disconnect Spotify");
        await flush();
        expect(screen.getByText("Connect Spotify")).toBeOnTheScreen();
    });
});

describe("the import's progress", () => {
    const setImports = (state: object) => act(async () => (useImports as unknown as { setState: (s: object) => void }).setState(state));

    it("shows nothing before an import", async () => {
        await show();
        expect(screen.queryByText("Import", { exact: true })).toBeOnTheScreen();
        expect(screen.queryByText(/to go ·/)).toBeNull();
    });

    it("counts what's left, done and not found, and can't leave while reading Spotify", async () => {
        await show();
        await setImports({
            fetching: "Mix",
            items: { a: item("a", "pending"), b: item("b", "downloading"), c: item("c", "done"), d: item("d", "unmatched"), e: item("e", "cancelled", { error: "Cancelled" }) },
        });
        expect(screen.getByText("Reading “Mix” from Spotify…")).toBeOnTheScreen();
        expect(screen.getByText("2 to go · 1 done · 2 not found")).toBeOnTheScreen();
        expect(screen.getByText("Band, Friend")).toBeOnTheScreen();
        expect(screen.getByText("Cancelled")).toBeOnTheScreen();
        await press("Go to downloads");
        expect(router.push).not.toHaveBeenCalled();
    });

    it("retries, matches by hand or skips a song not found", async () => {
        await show();
        await setImports({ items: { d: item("d", "unmatched") } });
        await fireEvent.press(screen.getByLabelText("Retry"));
        expect(retryItem).toHaveBeenCalledWith("d");
        await fireEvent.press(screen.getByLabelText("Find match"));
        expect(mockSheet.item).toMatchObject({ spotify: { spotifyId: "d" } });
        await act(async () => mockSheet.onClose!());
        expect(mockSheet.item).toBeNull();
        await press("icon:close");
        expect(skipItem).toHaveBeenCalledWith("d");
    });

    it("clears finished songs and cancels the rest", async () => {
        await show();
        await setImports({ items: { a: item("a", "matching"), c: item("c", "done") } });
        expect(screen.getByText("1 to go · 1 done")).toBeOnTheScreen();
        await press("Clear finished");
        expect(clearFinished).toHaveBeenCalled();
        await press("Cancel all");
        expect(cancelAll).toHaveBeenCalled();
        await setImports({ items: { c: item("c", "done") } });
        expect(screen.queryByText("Cancel all")).toBeNull();
        await setImports({ items: { a: item("a", "pending") } });
        expect(screen.queryByText("Clear finished")).toBeNull();
    });

    it("lists at most 50 songs not found", async () => {
        await show();
        await setImports({ items: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`x${i}`, item(`x${i}`, "unmatched")])) });
        expect(screen.getByText("0 to go · 0 done · 60 not found")).toBeOnTheScreen();
        expect(screen.getAllByLabelText("Retry")).toHaveLength(50);
    });
});
