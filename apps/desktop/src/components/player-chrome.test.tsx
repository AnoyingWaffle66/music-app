/** The bottom bar, player controls, now-playing card, devices panel and sidebar. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../enums/PlaybackState";
import { useDownloadStore } from "../online/download-store";
import { useImportStore } from "../spotify/import-store";
import { loadCollections, useCollectionsStore } from "../stores/collections-store";
import { useLibraryStore } from "../stores/library-store";
import { useNavigationStore, useSettingsNavStore, useVisualizerSettingStore } from "../stores/ui-store";
import { answer } from "../test/dialogs";
import { playlist, resetStore, track } from "../test/fixtures";
import { memoryUserLibraryStore } from "../test/memory-store";
import { renderApp } from "../test/render";
import { sessionMock } from "../test/session-mock";
import { useDevicesStore } from "../server/playback-sync";
import { BottomBar } from "./bottom-bar/BottomBar";
import { DevicesButton } from "./devices/DevicesButton";
import { DialogHost } from "./dialogs/DialogHost";
import { NowPlaying } from "./now-playing/NowPlaying";
import { PlayerControls } from "./player-controls/PlayerControls";
import { Sidebar } from "./sidebar/Sidebar";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

const source = { kind: "library", name: "All Songs" } as const;
const songs = [track({ id: "a", title: "Alpha", artist: "Band" }), track({ id: "b", title: "Beta" })];

beforeEach(async () => {
    sessionMock.reset();
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    resetStore(useDevicesStore);
    useLibraryStore.getState().addTracks(songs);
    await loadCollections(memoryUserLibraryStore({ playlists: [playlist("p", ["a"], { name: "Mix" })], likedTracks: [] }).store);
});

describe("BottomBar", () => {
    it("shows nothing playing, then the song with working controls", async () => {
        const { controller } = renderApp(<BottomBar />);
        expect(screen.getByText("Nothing playing")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Next track" })).toBeDisabled();

        await act(() => controller.playSource(source, songs, 0));
        expect(screen.getByRole("button", { name: "Alpha" })).toBeInTheDocument();
        expect(screen.getByText("Band")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Pause" }));
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED));
        await userEvent.click(screen.getByRole("button", { name: "Next track" }));
        await screen.findByRole("button", { name: "Beta" });
        expect(screen.getByText("Unknown Artist")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Previous track" }));
        await screen.findByRole("button", { name: "Alpha" });
        await userEvent.click(screen.getByRole("button", { name: "Toggle shuffle" }));
        expect(controller.getSnapshot().shuffle).toBe(true);
        await userEvent.click(screen.getByRole("button", { name: /^Repeat/ }));
    });

    it("opens the player and the queue", async () => {
        const { controller } = renderApp(<BottomBar />);
        await act(() => controller.playSource(source, songs, 0));
        await userEvent.click(screen.getByRole("button", { name: "Open player" }));
        expect(useNavigationStore.getState().page).toEqual({ name: "player" });
        const queue = screen.getByRole("button", { name: "Queue" });
        const before = useNavigationStore.getState().queueVisible;
        await userEvent.click(queue);
        expect(useNavigationStore.getState().queueVisible).toBe(!before);
        act(() => useNavigationStore.getState().navigate({ name: "songs" }));
        await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
        expect(useNavigationStore.getState().page.name).toBe("player");
        act(() => useNavigationStore.getState().navigate({ name: "songs" }));
        await userEvent.click(queue);
        expect(useNavigationStore.getState()).toMatchObject({ page: { name: "player" }, queueVisible: true });
    });

    it("opens the Lyrics page and goes back from it", async () => {
        renderApp(<BottomBar />);
        act(() => useNavigationStore.getState().navigate({ name: "albums" }));
        const lyrics = screen.getByRole("button", { name: "Lyrics" });
        await userEvent.click(lyrics);
        expect(useNavigationStore.getState().page).toEqual({ name: "lyrics" });
        expect(lyrics).toHaveAttribute("aria-pressed", "true");
        await userEvent.click(lyrics);
        expect(useNavigationStore.getState().page).toEqual({ name: "albums" });
        // Opened with nothing to go back to: the Player.
        act(() => useNavigationStore.setState({ page: { name: "lyrics" }, back: [] }));
        await userEvent.click(lyrics);
        expect(useNavigationStore.getState().page).toEqual({ name: "player" });
    });

    it("has a song menu that closes when the song changes", async () => {
        const { controller } = renderApp(<BottomBar />);
        await act(() => controller.playSource(source, songs, 0));
        fireEvent.contextMenu(screen.getByText("Band"));
        expect(screen.getByRole("menu")).toBeInTheDocument();
        await act(() => controller.next());
        expect(screen.queryByRole("menu")).toBeNull();
    });
});

describe("PlayerControls", () => {
    it("wires each control to its action", async () => {
        const actions = { togglePlayback: vi.fn(), previous: vi.fn(), next: vi.fn(), cycleRepeat: vi.fn(), toggleShuffle: vi.fn(), setVolume: vi.fn() };
        const onToggleQueue = vi.fn();
        render(<PlayerControls state={PlaybackState.PAUSED} volume={0.5} looping={false} repeatOne={false} shuffle queueVisible hasTracks currentTrackId="a" onToggleQueue={onToggleQueue} actions={actions} />);
        for (const name of ["Play", "Previous track", "Next track", "Toggle shuffle", "Toggle queue"]) await userEvent.click(screen.getByRole("button", { name }));
        await userEvent.click(screen.getByRole("button", { name: /^Repeat/ }));
        fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowLeft", keyCode: 37 });
        expect(actions.togglePlayback).toHaveBeenCalled();
        expect(actions.previous).toHaveBeenCalled();
        expect(actions.next).toHaveBeenCalled();
        expect(actions.toggleShuffle).toHaveBeenCalled();
        expect(actions.cycleRepeat).toHaveBeenCalled();
        expect(actions.setVolume).toHaveBeenCalledWith(0.49);
        expect(onToggleQueue).toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Toggle shuffle" })).toHaveAttribute("aria-pressed", "true");
    });
});

describe("NowPlaying", () => {
    const base = { source, currentIndex: 0, trackCount: 2, isPlayingFromPriority: false };

    it("describes where the song plays from", () => {
        const { rerender } = render(<NowPlaying {...base} track={songs[0]} />);
        expect(screen.getByText("Playing from All Songs · 1 of 2")).toBeInTheDocument();
        rerender(<NowPlaying {...base} source={null} track={songs[0]} />);
        expect(screen.getByText("1 of 2 tracks")).toBeInTheDocument();
        rerender(<NowPlaying {...base} track={songs[0]} isPlayingFromPriority />);
        expect(screen.getByText("Playing from queue")).toBeInTheDocument();
        rerender(<NowPlaying {...base} track={null} />);
        expect(screen.getByText("Nothing playing")).toBeInTheDocument();
        expect(screen.getByText("2 tracks in queue")).toBeInTheDocument();
        rerender(<NowPlaying {...base} track={null} trackCount={0} />);
        expect(screen.getByText("Queue is empty")).toBeInTheDocument();
    });

    it("joins the chosen parts on one line", () => {
        const { rerender } = render(<NowPlaying {...base} track={songs[1]} inlineMeta={{ title: true, artist: true, source: true }} />);
        expect(screen.getByTitle("Beta - Unknown Artist - Playing from All Songs · 1 of 2")).toBeInTheDocument();
        rerender(<NowPlaying {...base} track={null} inlineMeta={{ title: true, artist: false, source: false }} square />);
        expect(screen.getByTitle("Nothing playing")).toBeInTheDocument();
    });

    it("has a song menu that closes when the song changes", () => {
        const { rerender, container } = render(<NowPlaying {...base} track={songs[0]} />);
        fireEvent.contextMenu(container.querySelector(".now-playing__track")!);
        expect(screen.getByRole("menu")).toBeInTheDocument();
        rerender(<NowPlaying {...base} track={songs[1]} />);
        expect(screen.queryByRole("menu")).toBeNull();
    });
});

describe("DevicesButton", () => {
    const report = (fields = {}) => ({ trackId: "a", playing: true, position: 10, positionAt: Date.now(), duration: 200, queue: { source: null, trackIds: ["a"], index: 0 }, ...fields });
    const devices = [
        { deviceId: "me", deviceName: "This PC", current: true, online: true, state: null, updatedAt: null },
        { deviceId: "phone", deviceName: "Phone", current: false, online: true, state: report(), updatedAt: 1 },
        { deviceId: "tab", deviceName: "Tablet", current: false, online: false, state: report({ trackId: "zzz", playing: false, duration: 0 }), updatedAt: 1 },
        { deviceId: "tv", deviceName: "TV", current: false, online: true, state: null, updatedAt: 1 },
    ];

    it("is hidden without a server", () => {
        const { container } = renderApp(<DevicesButton />);
        expect(container).toBeEmptyDOMElement();
    });

    it("lists the other devices with remote controls", async () => {
        useLibraryStore.setState({ source: "server" });
        sessionMock.state.client = { devicePlayback: vi.fn(async () => devices), sendCommand: vi.fn(async () => {}) };
        const { controller } = renderApp(<DevicesButton />);
        await userEvent.click(screen.getByRole("button", { name: "Devices" }));
        const panel = await screen.findByRole("dialog", { name: "Your devices" });
        await within(panel).findByText("Phone");
        expect(within(panel).queryByText("This PC")).toBeNull();
        expect(within(panel).getByText(/playing at 0:1\d \/ 3:20/)).toBeInTheDocument();
        expect(within(panel).getByText("A song not in this library")).toBeInTheDocument();
        expect(within(panel).getByText("offline")).toBeInTheDocument();
        expect(within(panel).getByText("Nothing playing")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Devices" })).toHaveClass("devices__button--busy");

        await userEvent.click(within(panel).getByRole("button", { name: "Pause on Phone" }));
        await userEvent.click(within(panel).getByRole("button", { name: "Next on Phone" }));
        await userEvent.click(within(panel).getByRole("button", { name: "Previous on Phone" }));
        expect(sessionMock.state.client.sendCommand.mock.calls.map(c => c[1].kind)).toEqual(["pause", "next", "previous"]);

        const [here, disabled] = within(panel).getAllByRole("button", { name: "Play here" });
        expect(disabled).toBeDisabled();
        await userEvent.click(here);
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("a"));
    });

    it("shows loading, errors and an empty list, and closes on Escape or outside clicks", async () => {
        useLibraryStore.setState({ source: "server" });
        sessionMock.state.client = { devicePlayback: vi.fn(async () => Promise.reject(new Error("offline"))) };
        renderApp(<DevicesButton />);
        await userEvent.click(screen.getByRole("button", { name: "Devices" }));
        expect(await screen.findByText("offline")).toHaveClass("page__error");
        expect(screen.getByText("No other devices are paired with the server.")).toBeInTheDocument();
        await userEvent.keyboard("{Escape}");
        expect(screen.queryByRole("dialog")).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Devices" }));
        fireEvent.pointerDown(screen.getByRole("dialog"));
        fireEvent.keyDown(document, { key: "a" });
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        fireEvent.pointerDown(document.body);
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("shows a paused song with a Play button", async () => {
        useLibraryStore.setState({ source: "server" });
        sessionMock.state.client = { devicePlayback: vi.fn(async () => [{ ...devices[1], state: report({ playing: false }) }]), sendCommand: vi.fn(async () => {}) };
        renderApp(<DevicesButton />);
        await userEvent.click(screen.getByRole("button", { name: "Devices" }));
        await userEvent.click(await screen.findByRole("button", { name: "Play on Phone" }));
        expect(sessionMock.state.client.sendCommand.mock.calls[0][1]).toEqual({ kind: "play" });
    });
});

describe("Sidebar", () => {
    it("navigates and highlights the page's group", async () => {
        renderApp(<Sidebar />);
        await userEvent.click(screen.getByRole("button", { name: "Playlists" }));
        act(() => useNavigationStore.getState().navigate({ name: "albums" }));
        expect(screen.getByRole("button", { name: "Playlists" })).toHaveAttribute("aria-current", "page");
        await userEvent.click(screen.getByRole("button", { name: "Mix" }));
        expect(useNavigationStore.getState().page).toEqual({ name: "playlist", playlistId: "p" });
        await userEvent.click(screen.getByRole("button", { name: "Back" }));
        expect(useNavigationStore.getState().page.name).toBe("albums");
        await userEvent.click(screen.getByRole("button", { name: "Forward" }));
        expect(useNavigationStore.getState().page.name).toBe("playlist");
    });

    it("hides the Visualizer when turned off and counts active downloads", () => {
        useVisualizerSettingStore.setState({ showVisualizerPage: false });
        useDownloadStore.setState({ jobs: { r: {} as never } });
        useImportStore.setState({ items: Object.fromEntries((["pending", "matching", "unmatched", "cancelled", "done", "downloading"] as const).map((status, i) => [`s${i}`, { status } as never])) });
        renderApp(<Sidebar />);
        expect(screen.queryByRole("button", { name: "Visualizer" })).toBeNull();
        expect(screen.getByLabelText("5 active")).toHaveTextContent("5");
        act(() => useDownloadStore.setState({ jobs: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`r${i}`, {} as never])) }));
        expect(screen.getByText("99+")).toBeInTheDocument();
        useVisualizerSettingStore.setState({ showVisualizerPage: true });
        useImportStore.setState({ items: {} });
        useDownloadStore.setState({ jobs: {} });
    });

    it("creates playlists and has right-click menus", async () => {
        renderApp(
            <>
                <Sidebar />
                <DialogHost />
            </>
        );
        await userEvent.click(screen.getByRole("button", { name: "New playlist" }));
        await answer("Fresh");
        await screen.findByRole("button", { name: "Fresh" });
        fireEvent.contextMenu(screen.getByRole("button", { name: "Mix" }));
        expect(screen.getByRole("menuitem", { name: "Play" })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        fireEvent.contextMenu(screen.getByRole("button", { name: "Liked Songs" }));
        expect(screen.getByRole("menu")).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        fireEvent.contextMenu(screen.getByText("Your playlists"));
        expect(screen.getByRole("menuitem", { name: "New playlist" })).toBeInTheDocument();
        expect(useCollectionsStore.getState().playlists).toHaveLength(2);
    });

    it("shows the Settings sections while on Settings", async () => {
        renderApp(<Sidebar />);
        act(() => useNavigationStore.getState().navigate({ name: "settings" }));
        const panel = document.querySelector(".sidebar__settings")!;
        expect(panel).toHaveClass("sidebar__settings--open");
        const scrollIntoView = vi.fn();
        const card = document.body.appendChild(document.createElement("div"));
        card.id = "settings-section-server";
        card.scrollIntoView = scrollIntoView;
        await userEvent.click(within(panel as HTMLElement).getByRole("button", { name: "Server" }));
        expect(useSettingsNavStore.getState().activeSection).toBe("server");
        card.remove();
        await userEvent.click(within(panel as HTMLElement).getByRole("button", { name: "Back, leave settings" }));
        expect(useNavigationStore.getState().page.name).toBe("songs");
        act(() => {
            resetStore(useNavigationStore);
            useNavigationStore.getState().navigate({ name: "settings" });
            useNavigationStore.setState({ back: [] });
        });
        await userEvent.click(within(panel as HTMLElement).getByRole("button", { name: "Back, leave settings" }));
        expect(useNavigationStore.getState().page.name).toBe("songs");
    });
});
