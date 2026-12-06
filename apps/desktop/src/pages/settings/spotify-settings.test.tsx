import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useImportStore } from "../../spotify/import-store";
import { SPOTIFY_DASHBOARD_URL, SPOTIFY_REDIRECT_URI } from "../../spotify/spotify-api";
import { useSpotifySession } from "../../spotify/spotify-session";
import { useLibraryStore } from "../../stores/library-store";
import { useNavigationStore, useToastStore } from "../../stores/ui-store";
import { resetStore } from "../../test/fixtures";
import { sessionMock } from "../../test/session-mock";
import { openUrl } from "../../test/tauri";
import { SpotifySection } from "./SpotifySection";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);
const spotify = vi.hoisted(() => ({
    cancelSpotifyConnect: vi.fn(),
    connectSpotify: vi.fn(async () => {}),
    disconnectSpotify: vi.fn(async () => {}),
    loadSpotifyLibrary: vi.fn(async () => {}),
    refreshSpotifyStatus: vi.fn(async () => {}),
    setClientId: vi.fn(),
}));
vi.mock("../../spotify/spotify-session", async importOriginal => {
    const real = await importOriginal<typeof import("../../spotify/spotify-session")>();
    // Typing still updates the store, like the real one.
    spotify.setClientId.mockImplementation((id: string) => real.useSpotifySession.setState({ clientId: id }));
    return { ...real, ...spotify };
});
const importFromSpotify = vi.hoisted(() => vi.fn(async (_r: unknown) => ({ inLibrary: 3, queued: 0 })));
vi.mock("../../spotify/import-store", async importOriginal => ({ ...(await importOriginal<typeof import("../../spotify/import-store")>()), importFromSpotify }));
const onServer = vi.hoisted(() => ({ value: false }));
vi.mock("../../spotify/spotify-api", async importOriginal => ({ ...(await importOriginal<typeof import("../../spotify/spotify-api")>()), spotifyOnServer: () => onServer.value }));

const toast = () => useToastStore.getState().toasts[0]?.message;
const CLIENT_ID = "a".repeat(32);

const playlist = (id: string, fields: Record<string, unknown> = {}) => ({ id, name: `List ${id}`, importable: true, trackCount: 4, ownerName: "Me", imageUrl: null, ...fields });
const library = {
    likedCount: 120,
    playlists: [playlist("f", { name: "Followed", importable: false }), playlist("p1"), playlist("p2", { trackCount: null, ownerName: null })],
};

beforeEach(() => {
    sessionMock.reset();
    resetStore(useSpotifySession);
    resetStore(useImportStore);
    resetStore(useToastStore);
    resetStore(useNavigationStore);
    resetStore(useLibraryStore);
    useSpotifySession.setState({ clientId: "" });
    useLibraryStore.setState({ musicFolder: "/m" });
    onServer.value = false;
    Object.values(spotify).forEach(fn => fn.mockClear());
    importFromSpotify.mockClear();
});
afterEach(() => vi.restoreAllMocks());

const connected = (extra: Record<string, unknown> = {}) => useSpotifySession.setState({ phase: "connected", user: { id: "u1", displayName: "Sam" }, ...extra } as never);

describe("SpotifySection before connecting", () => {
    it("checks the connection and walks through getting a Client ID", async () => {
        render(<SpotifySection />);
        expect(spotify.refreshSpotifyStatus).toHaveBeenCalled();
        const steps = screen.getByText("How to get your Client ID").closest("details")!;
        expect(steps).toHaveAttribute("open");
        await userEvent.click(screen.getByRole("button", { name: "Spotify developer dashboard" }));
        expect(openUrl).toHaveBeenCalledWith(SPOTIFY_DASHBOARD_URL);
        expect(screen.getByText(SPOTIFY_REDIRECT_URI)).toBeInTheDocument();
        await userEvent.click(screen.getByText("How to get your Client ID"));
        expect(steps).not.toHaveAttribute("open");
        // Only the server note shows with a server.
        expect(screen.queryByText(/The server runs imports/)).toBeNull();
    });

    it("keeps the steps closed once a Client ID is saved", () => {
        useSpotifySession.setState({ clientId: CLIENT_ID });
        render(<SpotifySection />);
        expect(screen.getByText("How to get your Client ID").closest("details")).not.toHaveAttribute("open");
    });

    it("copies the redirect address", async () => {
        const writeText = vi.fn(async () => {});
        Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
        render(<SpotifySection />);
        await userEvent.click(screen.getByRole("button", { name: "Copy" }));
        expect(writeText).toHaveBeenCalledWith(SPOTIFY_REDIRECT_URI);
        expect(toast()).toBe("Copied");
        writeText.mockRejectedValueOnce(new Error("no"));
        await userEvent.click(screen.getByRole("button", { name: "Copy" }));
        expect(toast()).toBe("Couldn't copy");
    });

    it("connects only with a 32-character Client ID", async () => {
        render(<SpotifySection />);
        const input = screen.getByRole("textbox", { name: "Spotify Client ID" });
        const connect = screen.getByRole("button", { name: "Connect" });
        await userEvent.type(input, "short");
        expect(connect).toBeDisabled();
        fireEvent.submit(input.closest("form")!);
        expect(spotify.connectSpotify).not.toHaveBeenCalled();
        await userEvent.clear(input);
        await userEvent.type(input, ` ${CLIENT_ID} `);
        await userEvent.click(connect);
        expect(spotify.connectSpotify).toHaveBeenCalled();
    });

    it("waits for the browser, with a way to cancel, and shows errors", async () => {
        useSpotifySession.setState({ phase: "connecting", clientId: CLIENT_ID, error: "Login cancelled." });
        render(<SpotifySection />);
        expect(screen.getByText("Approve access in your browser…")).toBeInTheDocument();
        expect(screen.getByRole("textbox", { name: "Spotify Client ID" })).toBeDisabled();
        fireEvent.submit(screen.getByRole("textbox", { name: "Spotify Client ID" }).closest("form")!);
        expect(spotify.connectSpotify).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(spotify.cancelSpotifyConnect).toHaveBeenCalled();
        expect(screen.getByText("Login cancelled.")).toBeInTheDocument();
    });

    it("explains that the server runs imports", () => {
        onServer.value = true;
        render(<SpotifySection />);
        expect(screen.getByText(/The server runs imports/)).toBeInTheDocument();
    });
});

describe("SpotifySection connected", () => {
    const row = (name: string) => screen.getByText(name).closest("label")!;
    const check = (name: string) => within(row(name)).getByRole("checkbox");

    it("shows who's connected and disconnects", async () => {
        connected({ user: { id: "u1", displayName: null }, error: "Rate limited" });
        render(<SpotifySection />);
        expect(screen.getByText("u1")).toBeInTheDocument();
        expect(screen.getByText("Rate limited")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
        expect(spotify.disconnectSpotify).toHaveBeenCalled();
    });

    it("loads the playlists on request", async () => {
        connected();
        render(<SpotifySection />);
        expect(screen.getByText("Sam")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Load playlists" }));
        expect(spotify.loadSpotifyLibrary).toHaveBeenCalled();
        act(() => useSpotifySession.setState({ loadingLibrary: true }));
        expect(screen.getByText("Loading your playlists…")).toBeInTheDocument();
    });

    it("lists Liked Songs and importable playlists first, explaining followed ones", async () => {
        connected({ library });
        render(<SpotifySection />);
        const names = [...document.querySelectorAll(".spotify-import__name")].map(el => el.textContent);
        expect(names).toEqual(["Liked Songs", "List p1", "List p2", "Followed"]);
        expect(within(row("Liked Songs")).getByText("120 songs")).toBeInTheDocument();
        expect(within(row("List p1")).getByText("4 songs · by Me")).toBeInTheDocument();
        expect(row("List p2").querySelector(".spotify-import__meta")).toHaveTextContent(/^$/);
        expect(within(row("Followed")).getByText("Followed playlist: Spotify doesn't share its songs")).toBeInTheDocument();
        expect(row("Followed")).toHaveClass("spotify-import__row--disabled");
        expect(check("Followed")).toBeDisabled();

        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
        expect(spotify.loadSpotifyLibrary).toHaveBeenCalled();
        act(() => useSpotifySession.setState({ loadingLibrary: true }));
        expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
    });

    it("selects all importable lists, or none", async () => {
        connected({ library });
        render(<SpotifySection />);
        const all = screen.getByRole("checkbox", { name: "Select all" });
        expect(screen.getByRole("button", { name: "Import selected" })).toBeDisabled();
        await userEvent.click(all);
        expect(screen.getByRole("button", { name: "Import 3 selected" })).toBeEnabled();
        expect(check("Followed")).not.toBeChecked();
        await userEvent.click(check("List p1"));
        expect(all).not.toBeChecked();
        await userEvent.click(check("List p1"));
        expect(all).toBeChecked();
        await userEvent.click(all);
        expect(screen.getByRole("button", { name: "Import selected" })).toBeDisabled();
    });

    it("imports what's already here and says so", async () => {
        connected({ library });
        render(<SpotifySection />);
        await userEvent.click(check("Liked Songs"));
        await userEvent.click(check("List p2"));
        await userEvent.click(screen.getByRole("button", { name: "Import 2 selected" }));
        expect(importFromSpotify).toHaveBeenCalledWith({ liked: true, playlists: [expect.objectContaining({ id: "p2" })] });
        await vi.waitFor(() => expect(toast()).toBe("Imported 3 songs"));
        expect(screen.getByRole("button", { name: "Import selected" })).toBeDisabled();
        expect(useNavigationStore.getState().page.name).not.toBe("downloads");
    });

    it("opens Downloads when songs need downloading", async () => {
        importFromSpotify.mockResolvedValueOnce({ inLibrary: 1, queued: 5 });
        connected({ library });
        render(<SpotifySection />);
        await userEvent.click(check("List p1"));
        await userEvent.click(screen.getByRole("button", { name: "Import 1 selected" }));
        await vi.waitFor(() => expect(toast()).toBe("1 song already in your library, 5 to download"));
        expect(useNavigationStore.getState().page).toEqual({ name: "downloads" });
        expect(importFromSpotify).toHaveBeenCalledWith({ liked: false, playlists: [expect.objectContaining({ id: "p1" })] });
    });

    it("says why an import failed, keeping the selection", async () => {
        let fail!: (error: unknown) => void;
        importFromSpotify.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
        connected({ library });
        render(<SpotifySection />);
        await userEvent.click(check("List p1"));
        await userEvent.click(screen.getByRole("button", { name: "Import 1 selected" }));
        expect(screen.getByRole("button", { name: "Importing…" })).toBeDisabled();
        await act(async () => fail({ kind: "notConnected", message: "x" }));
        expect(toast()).toMatch(/^Import failed: /);
        expect(screen.getByRole("button", { name: "Import 1 selected" })).toBeEnabled();
    });

    it("shows what an import is fetching, and needs a music folder or a server", () => {
        useLibraryStore.setState({ musicFolder: null });
        connected({ library });
        render(<SpotifySection />);
        expect(screen.getByText("Choose a music folder above before importing.")).toBeInTheDocument();
        act(() => useImportStore.setState({ fetching: "Reading List p1…" }));
        expect(screen.getByText("Reading List p1…")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Importing…" })).toBeDisabled();
    });

    it("imports to the server without a music folder", () => {
        onServer.value = true;
        useLibraryStore.setState({ musicFolder: null });
        connected({ library });
        render(<SpotifySection />);
        expect(screen.queryByText("Choose a music folder above before importing.")).toBeNull();
    });
});
