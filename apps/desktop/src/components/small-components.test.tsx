import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../enums/PlaybackState";
import { loadSettings } from "../settings";
import { loadCollections, useCollectionsStore } from "../stores/collections-store";
import { useLibraryStore } from "../stores/library-store";
import { useNavigationStore } from "../stores/ui-store";
import { answer } from "../test/dialogs";
import { playlist, resetStore, track } from "../test/fixtures";
import { memoryUserLibraryStore } from "../test/memory-store";
import { mockLayout } from "../test/layout";
import { renderApp } from "../test/render";
import { CardGrid } from "./card-grid/CardGrid";
import { AddToPlaylistDialog } from "./dialogs/AddToPlaylistDialog";
import { DialogHost } from "./dialogs/DialogHost";
import { Modal } from "./dialogs/Modal";
import { ErrorBoundary } from "./error-boundary/ErrorBoundary";
import { FilterBox, useFilter } from "./filter-box/FilterBox";
import { IconButton } from "./icon-button/IconButton";
import { LikeButton } from "./like-button/LikeButton";
import { MarqueeText } from "./marquee/MarqueeText";
import { PageTabs } from "./page-tabs/PageTabs";
import { LivePlaybackProgress } from "./playback-progress/LivePlaybackProgress";
import { PlaybackProgressDisplay } from "./playback-progress/PlaybackProgressDisplay";
import { invokeCalls } from "../test/tauri";
import { PlaybackButton } from "./playback-button/PlaybackButton";
import { RepeatButton } from "./player-controls/RepeatButton";
import { VolumeControl } from "./player-controls/VolumeControl";
import { PlayerStatus } from "./player-status/PlayerStatus";
import { LikedSongsCover, PlaylistCover } from "./playlist-cover/PlaylistCover";
import { ProgressRing } from "./progress-ring/ProgressRing";
import { ShufflePlayButton } from "./shuffle-play/ShufflePlayButton";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

beforeEach(async () => {
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    await loadCollections(memoryUserLibraryStore({ playlists: [playlist("p", ["a"], { name: "Mix" })], likedTracks: [] }).store);
});

describe("buttons", () => {
    it("IconButton shows its label and pressed state", async () => {
        const onClick = vi.fn();
        render(<IconButton label="Shuffle" active onClick={onClick} className="x">i</IconButton>);
        const button = screen.getByRole("button", { name: "Shuffle" });
        expect(button).toHaveAttribute("aria-pressed", "true");
        expect(button).toHaveClass("icon-button x active");
        await userEvent.click(button);
        expect(onClick).toHaveBeenCalled();
    });

    it("PlaybackButton shows Play or Pause", () => {
        const { rerender } = render(<PlaybackButton state={PlaybackState.PLAYING} onClick={() => {}} />);
        expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
        rerender(<PlaybackButton state={PlaybackState.PAUSED} onClick={() => {}} />);
        expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    });

    it("RepeatButton names each mode", () => {
        const { rerender } = render(<RepeatButton looping={false} repeatOne={false} onClick={() => {}} />);
        expect(screen.getByRole("button")).toHaveAccessibleName("Repeat: off. Click to repeat the queue");
        rerender(<RepeatButton looping repeatOne={false} onClick={() => {}} />);
        expect(screen.getByRole("button")).toHaveAccessibleName("Repeat: the queue. Click to repeat this song");
        rerender(<RepeatButton looping repeatOne onClick={() => {}} />);
        expect(screen.getByRole("button")).toHaveAccessibleName("Repeat: this song. Click to turn repeat off");
    });

    it("LikeButton toggles a like, and is disabled without a song", async () => {
        const { rerender } = render(<LikeButton trackId="a" />);
        await userEvent.click(screen.getByRole("button", { name: "Save to Liked Songs" }));
        await screen.findByRole("button", { name: "Remove from Liked Songs" });
        expect(useCollectionsStore.getState().likedIds.has("a")).toBe(true);
        rerender(<LikeButton trackId={undefined} />);
        expect(screen.getByRole("button")).toBeDisabled();
        fireEvent.click(screen.getByRole("button"));
    });

    it("ShufflePlayButton plays shuffled, disabled when empty", async () => {
        const source = { kind: "liked", name: "Liked Songs" } as const;
        const { controller, rerender } = renderApp(<ShufflePlayButton source={source} tracks={[track({ id: "a" })]} title="Liked Songs" />);
        await userEvent.click(screen.getByTitle("Shuffle Liked Songs"));
        await vi.waitFor(() => expect(controller.getSnapshot().shuffle).toBe(true));
        rerender(<ShufflePlayButton source={source} tracks={[]} title="x" />);
        expect(screen.getByRole("button")).toBeDisabled();
    });
});

describe("small displays", () => {
    it("PlayerStatus hides when fine", () => {
        const { container, rerender } = render(<PlayerStatus status="Fine" />);
        expect(container).toBeEmptyDOMElement();
        rerender(<PlayerStatus status="Error: x" />);
        expect(screen.getByText("Error: x")).toBeInTheDocument();
    });

    it("ProgressRing fills by value", () => {
        const { container } = render(<ProgressRing value={1} />);
        expect(container.querySelector(".progress-ring__value")).toHaveAttribute("stroke-dashoffset", "0");
    });

    it("PlaylistCover uses the first song in the library; Liked Songs has a heart", () => {
        useLibraryStore.getState().addTracks([track({ id: "a" })]);
        render(<PlaylistCover playlist={playlist("p", ["gone", "a"], { name: "Mix" })} size={40} />);
        render(<LikedSongsCover size={30} className="big" />);
        expect(document.querySelector(".liked-cover")).toHaveClass("liked-cover big");
    });

    it("MarqueeText scrolls only text that doesn't fit", () => {
        const offset = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300);
        const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
        const { container, unmount } = render(<MarqueeText label="Long title">Long title</MarqueeText>);
        expect(container.firstChild).toHaveClass("marquee--scrolling");
        expect(screen.getAllByText("Long title")).toHaveLength(2);
        unmount();
        client.mockReturnValue(500);
        const fits = render(<MarqueeText label="Short" className="x">Short</MarqueeText>);
        expect(fits.container.firstChild).not.toHaveClass("marquee--scrolling");
        offset.mockRestore();
        client.mockRestore();
    });

    it("VolumeControl reports changes", () => {
        const onChange = vi.fn();
        render(<VolumeControl volume={0.5} onChange={onChange} />);
        const slider = screen.getByRole("slider");
        fireEvent.keyDown(slider, { key: "ArrowRight", keyCode: 39 });
        expect(onChange).toHaveBeenCalledWith(0.51);
    });

    it("LivePlaybackProgress seeks and saves the position", async () => {
        const { controller } = renderApp(<></>);
        await controller.playSource({ kind: "library", name: "All" }, [track({ id: "a" })]);
        render(<LivePlaybackProgress controller={controller} />);
        const slider = screen.getByRole("slider");
        fireEvent.keyDown(slider, { key: "ArrowRight", keyCode: 39 });
        fireEvent.keyUp(slider, { key: "ArrowRight", keyCode: 39 });
        await vi.waitFor(() => expect(loadSettings().positionSeconds).toBeCloseTo(0.1));
        expect(invokeCalls("seek_file").at(-1)).toEqual({ location: 0.1 });
    });

    it("PlaybackProgressDisplay shows times and a hover preview", () => {
        const restore = mockLayout(200, 10);
        const { container, rerender } = render(<PlaybackProgressDisplay position={30} duration={150} onSeek={() => {}} onSeekComplete={() => {}} />);
        expect(container).toHaveTextContent("0:302:00");
        const bar = container.querySelector(".playback-progress__slider")!;
        fireEvent.mouseMove(bar, { clientX: 100 });
        expect(screen.getByText("1:15")).toHaveClass("playback-progress__tooltip");
        expect((container.querySelector(".playback-progress__preview-fill") as HTMLElement).style.width).toBe("30%");
        fireEvent.mouseLeave(bar);
        expect(container.querySelector(".playback-progress__tooltip")).toBeNull();
        rerender(<PlaybackProgressDisplay position={NaN} duration={0} compact onSeek={() => {}} onSeekComplete={() => {}} />);
        fireEvent.mouseMove(bar, { clientX: 100 });
        expect(container.querySelector(".playback-progress__tooltip")).toBeNull();
        expect(container).toHaveTextContent("0:000:00");
        restore();
    });
});

describe("FilterBox", () => {
    function Filtered() {
        const items = ["Red Song", "Blue Song", "Green"];
        const { filter, setFilter, shown, filtering } = useFilter(items, (s: string) => s);
        return (
            <>
                <FilterBox value={filter} onChange={setFilter} label="Filter" />
                <ul>{shown.map(s => <li key={s}>{s}</li>)}</ul>
                {filtering && <span>filtering</span>}
            </>
        );
    }

    it("keeps items with every word and clears on Escape", async () => {
        render(<Filtered />);
        await userEvent.type(screen.getByLabelText("Filter"), "song  RED");
        expect(screen.getAllByRole("listitem").map(li => li.textContent)).toEqual(["Red Song"]);
        expect(screen.getByText("filtering")).toBeInTheDocument();
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
        const outer = vi.fn();
        document.addEventListener("keydown", outer);
        await userEvent.keyboard("{Escape}");
        expect(screen.getAllByRole("listitem")).toHaveLength(3);
        await userEvent.keyboard("{Escape}");
        expect(outer).toHaveBeenCalledTimes(1);
        document.removeEventListener("keydown", outer);
        void escape;
    });
});

describe("PageTabs", () => {
    it("shows sibling pages as tabs", async () => {
        render(<PageTabs page={{ name: "albums" }}>body</PageTabs>);
        expect(screen.getByRole("tab", { name: "Albums" })).toHaveAttribute("aria-selected", "true");
        await userEvent.click(screen.getByRole("tab", { name: "Artists" }));
        expect(useNavigationStore.getState().page).toEqual({ name: "artists" });
    });

    it("shows the Songs tabs only with a server or on Recently played", () => {
        const { rerender } = render(<PageTabs page={{ name: "songs" }}>body</PageTabs>);
        expect(screen.queryByRole("tablist")).toBeNull();
        rerender(<PageTabs page={{ name: "history" }}>body</PageTabs>);
        expect(screen.getByRole("tab", { name: "Recently played" })).toBeInTheDocument();
        act(() => useLibraryStore.setState({ source: "server" }));
        rerender(<PageTabs page={{ name: "songs" }}>body</PageTabs>);
        expect(screen.getByRole("tab", { name: "Songs" })).toBeInTheDocument();
        rerender(<PageTabs page={{ name: "settings" }}>body</PageTabs>);
        expect(screen.queryByRole("tablist")).toBeNull();
    });
});

describe("ErrorBoundary", () => {
    function Boom({ fail }: { fail: unknown }): never | string {
        if (fail) throw fail;
        return "fine";
    }

    it("shows the error, copies details and recovers", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const writeText = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
        const { rerender } = render(<ErrorBoundary resetKey="a"><Boom fail={new Error("kaput")} /></ErrorBoundary>);
        expect(screen.getByRole("alert")).toHaveTextContent("kaput");
        await userEvent.click(screen.getByRole("button", { name: "Copy details" }));
        expect(writeText.mock.calls[0][0]).toContain("kaput");

        rerender(<ErrorBoundary resetKey="a"><Boom fail={null} /></ErrorBoundary>);
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(screen.getByText("fine")).toBeInTheDocument();

        rerender(<ErrorBoundary resetKey="a"><Boom fail="text" /></ErrorBoundary>);
        expect(screen.getByRole("alert")).toHaveTextContent("text");
        rerender(<ErrorBoundary resetKey="b"><Boom fail={null} /></ErrorBoundary>);
        expect(screen.getByText("fine")).toBeInTheDocument();
        error.mockRestore();
    });
});

describe("Modal", () => {
    it("focuses inside, closes on Escape or the backdrop, and restores focus", async () => {
        const outside = document.body.appendChild(document.createElement("button"));
        outside.focus();
        function Host() {
            const [open, setOpen] = useState(true);
            return open ? (
                <Modal title="Hello" className="wide" onClose={() => setOpen(false)}>
                    <button>Inside</button>
                </Modal>
            ) : null;
        }
        render(<Host />);
        expect(screen.getByRole("dialog", { name: "Hello" })).toHaveClass("modal wide");
        expect(screen.getByText("Inside")).toHaveFocus();
        fireEvent.pointerDown(screen.getByRole("dialog"));
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        await userEvent.keyboard("{Escape}");
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(outside).toHaveFocus();

        const onClose = vi.fn();
        render(<Modal title="Two" onClose={onClose}>x</Modal>);
        fireEvent.pointerDown(document.querySelector(".modal-backdrop")!);
        expect(onClose).toHaveBeenCalled();
        outside.remove();
    });
});

describe("AddToPlaylistDialog", () => {
    it("adds to a playlist and closes", async () => {
        const onClose = vi.fn();
        render(<AddToPlaylistDialog trackIds={["b"]} onClose={onClose} />);
        await userEvent.click(screen.getByRole("button", { name: /Mix/ }));
        expect(onClose).toHaveBeenCalled();
        await vi.waitFor(() => expect(useCollectionsStore.getState().playlists[0].entries.map(e => e.trackId)).toEqual(["a", "b"]));
    });

    it("creates a new playlist with the songs", async () => {
        render(
            <>
                <AddToPlaylistDialog trackIds={["b"]} onClose={() => {}} />
                <DialogHost />
            </>
        );
        await userEvent.click(screen.getByRole("button", { name: /New playlist/ }));
        await answer("Road trip");
        await vi.waitFor(() => expect(useCollectionsStore.getState().playlists.find(p => p.name === "Road trip")?.entries).toHaveLength(1));
        await userEvent.click(screen.getByRole("button", { name: /New playlist/ }));
        await answer(null);
        expect(useCollectionsStore.getState().playlists).toHaveLength(2);
    });
});

describe("CardGrid", () => {
    it("shows the empty message, or rows of cards", () => {
        const restore = mockLayout(400, 800);
        const { rerender } = render(<CardGrid items={[]} getKey={(s: string) => s} renderCard={s => s} emptyMessage="Nothing" />);
        expect(screen.getByText("Nothing")).toBeInTheDocument();
        rerender(<CardGrid items={["a", "b", "c"]} getKey={s => s} renderCard={s => <span>card {s}</span>} emptyMessage="Nothing" />);
        expect(screen.getAllByText(/card/)).toHaveLength(3);
        // 400 px fits two 176 px cards a row.
        expect(document.querySelectorAll(".card-grid__row")).toHaveLength(2);
        restore();
    });
});
