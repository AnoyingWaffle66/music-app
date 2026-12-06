import { saveOutbox } from "@music/sync";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_IDLE_CARD, DEFAULT_IDLE_VISUALIZER, DEFAULT_VISUALIZER, loadSettings, mergeSettings } from "../../settings";
import { useSyncStore } from "../../server/sync";
import { useLibraryStore } from "../../stores/library-store";
import { setIdleVisualizerOption, setVisualizerOption, useIdleSettingStore, useVisualizerSettingStore } from "../../stores/ui-store";
import { resetStore, track } from "../../test/fixtures";
import { renderApp } from "../../test/render";
import { sessionMock } from "../../test/session-mock";
import { onInvoke } from "../../test/tauri";
import { IdleModeSection } from "./IdleModeSection";
import { IdlePreview } from "./IdlePreview";
import { Segmented } from "./Segmented";
import { SyncStatus } from "./SyncStatus";
import { VisualizerSection } from "./VisualizerSection";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

beforeEach(() => {
    sessionMock.reset();
    resetStore(useLibraryStore);
    resetStore(useSyncStore);
    useIdleSettingStore.setState({ idleHideEnabled: true, idleHideSeconds: 30, idleCard: DEFAULT_IDLE_CARD, idleVisualizer: DEFAULT_IDLE_VISUALIZER });
    useVisualizerSettingStore.setState({ visualizer: DEFAULT_VISUALIZER, showVisualizerPage: true });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    // Songs whose file name starts with "bare" have no cover.
    onInvoke("get_track_artwork", (args: { path: string }) => (args.path.includes("/bare") ? null : `/cache/${args.path.split("/").pop()}.jpg`));
});
afterEach(() => vi.restoreAllMocks());

const radio = (group: string, name: string) => within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name });
const box = (name: string) => screen.getByRole("checkbox", { name });
const idle = () => useIdleSettingStore.getState();
const viz = () => useVisualizerSettingStore.getState().visualizer;
const press = (slider: HTMLElement, key: "ArrowRight" | "ArrowLeft") =>
    fireEvent.keyDown(slider, { key, keyCode: key === "ArrowRight" ? 39 : 37 });

describe("Segmented", () => {
    it("marks the chosen option and reports picks", async () => {
        const onChange = vi.fn();
        const { rerender } = render(<Segmented label="Size" options={[{ value: 1, label: "One" }, { value: 2, label: "Two" }]} value={1} onChange={onChange} />);
        expect(radio("Size", "One")).toHaveAttribute("aria-checked", "true");
        expect(radio("Size", "One")).toHaveClass("settings-segmented__option--selected");
        expect(radio("Size", "Two")).not.toHaveClass("settings-segmented__option--selected");
        await userEvent.click(radio("Size", "Two"));
        expect(onChange).toHaveBeenCalledWith(2);
        rerender(<Segmented label="Size" options={[{ value: 1, label: "One" }]} value={1} disabled onChange={onChange} />);
        expect(radio("Size", "One")).toBeDisabled();
    });
});

describe("SyncStatus", () => {
    it("shows nothing while offline with nothing waiting", () => {
        const { container } = render(<SyncStatus />);
        expect(container).toBeEmptyDOMElement();
    });

    it("says everything is in sync while online", () => {
        sessionMock.module.useServerSession.setState({ status: { kind: "online" } });
        render(<SyncStatus />);
        expect(screen.getByText("Everything is in sync.")).toBeInTheDocument();
    });

    it("counts the changes waiting for the server, with the last error", () => {
        mergeSettings({ server: { ...loadSettings().server, serverId: "srv" } as never });
        saveOutbox("srv", [{ kind: "setLiked", trackId: "a", liked: true }, { kind: "setLiked", trackId: "b", liked: true }]);
        useSyncStore.setState({ error: "boom" });
        render(<SyncStatus />);
        expect(screen.getByText("2 changes to playlists and likes will sync when the server is back.")).toBeInTheDocument();
        expect(screen.getByText("Last sync failed: boom")).toBeInTheDocument();
    });

    it("shows what's syncing, without the old error", () => {
        useSyncStore.setState({ running: true, error: "old" });
        const { container } = render(<SyncStatus />);
        expect(screen.getByText("Syncing…")).toBeInTheDocument();
        expect(container.querySelector(".spinner")).not.toBeNull();
        expect(screen.queryByText(/Last sync failed/)).toBeNull();
        act(() => useSyncStore.setState({ step: "Sending playlists…" }));
        expect(screen.getByText("Sending playlists…")).toBeInTheDocument();
        act(() => useSyncStore.setState({ upload: { done: 3, total: 9 } as never }));
        expect(screen.getByText("Uploading this device's songs: 3 of 9…")).toBeInTheDocument();
    });
});

describe("VisualizerSection", () => {
    it("toggles the sidebar link and picks a style from the previews", async () => {
        renderApp(<VisualizerSection />);
        await userEvent.click(box("Show the Visualizer page in the sidebar"));
        expect(useVisualizerSettingStore.getState().showVisualizerPage).toBe(false);
        expect(loadSettings().showVisualizerPage).toBe(false);

        const styles = screen.getByRole("radiogroup", { name: "Style" });
        expect(within(styles).getAllByRole("radio")).toHaveLength(4);
        expect(within(styles).getByRole("radio", { name: "Spectrum bars" })).toHaveClass("settings-viz__style--selected");
        await userEvent.click(within(styles).getByRole("radio", { name: "Waveform" }));
        expect(viz().style).toBe("wave");
        expect(within(styles).getByRole("radio", { name: "Waveform" })).toHaveAttribute("aria-checked", "true");
    });

    it("shows the spin options only while spinning, with right meaning faster", async () => {
        renderApp(<VisualizerSection />);
        expect(screen.queryByRole("radiogroup", { name: "Spin direction" })).toBeNull();
        await userEvent.click(box("Spin the cover art"));
        expect(viz().spinCover).toBe(true);
        await userEvent.click(radio("Spin direction", "Clockwise"));
        expect(viz().spinDirection).toBe("clockwise");
        press(screen.getByRole("slider", { name: "Cover spin speed" }), "ArrowRight");
        expect(viz().spinSeconds).toBe(14);
        await userEvent.click(box("Show the cover as a vinyl record"));
        expect(viz().vinylCover).toBe(true);
    });

    it("sets the color, density, sensitivity and smoothing", async () => {
        renderApp(<VisualizerSection />);
        await userEvent.click(radio("Color", "Accent"));
        await userEvent.click(radio("Bar density", "High"));
        press(screen.getByRole("slider", { name: "Visualizer sensitivity" }), "ArrowRight");
        press(screen.getByRole("slider", { name: "Visualizer smoothing" }), "ArrowLeft");
        expect(viz()).toMatchObject({ color: "accent", barCount: 96 });
        expect(viz().sensitivity).toBeCloseTo(1.05);
        expect(viz().smoothing).toBeCloseTo(0.75);
        expect(loadSettings().visualizer.barCount).toBe(96);
    });
});

describe("IdleModeSection", () => {
    const delay = () => screen.getByRole("spinbutton", { name: "Idle delay in seconds" });

    it("turns hiding on and off, disabling its options while off", async () => {
        renderApp(<IdleModeSection />);
        await userEvent.click(box("Hide the sidebar and controls when idle"));
        expect(idle().idleHideEnabled).toBe(false);
        expect(delay()).toBeDisabled();
        expect(box("Bounce around the screen")).toBeDisabled();
        expect(box("Show the visualizer (CPU intensive)")).toBeDisabled();
        expect(document.querySelector(".settings-idle-card")).toHaveClass("settings-idle--disabled");
    });

    it("commits a typed delay on Enter or blur, and drops one that's out of range", async () => {
        renderApp(<IdleModeSection />);
        await userEvent.clear(delay());
        await userEvent.type(delay(), "45{Enter}");
        expect(idle().idleHideSeconds).toBe(45);
        expect(loadSettings().idleHideSeconds).toBe(45);

        await userEvent.clear(delay());
        await userEvent.type(delay(), "5000");
        fireEvent.blur(delay());
        expect(idle().idleHideSeconds).toBe(45);
        expect(delay()).toHaveValue(45);

        // A fraction isn't a whole number of seconds.
        fireEvent.change(delay(), { target: { value: "2.5" } });
        fireEvent.keyDown(delay(), { key: "Enter" });
        expect(idle().idleHideSeconds).toBe(45);

        await userEvent.clear(delay());
        await userEvent.type(delay(), "7{Escape}");
        expect(delay()).toHaveValue(45);
        // Blurring with nothing typed changes nothing.
        fireEvent.blur(delay());
        expect(idle().idleHideSeconds).toBe(45);

        await userEvent.clear(delay());
        await userEvent.type(delay(), "3600");
        fireEvent.blur(delay());
        expect(idle().idleHideSeconds).toBe(3600);
    });

    it("moves the delay with the slider, pinning custom values to its ends", () => {
        useIdleSettingStore.setState({ idleHideSeconds: 600 });
        renderApp(<IdleModeSection />);
        const slider = screen.getByRole("slider", { name: "Idle delay in seconds" });
        expect(slider).toHaveAttribute("aria-valuenow", "120");
        fireEvent.change(delay(), { target: { value: "9" } });
        press(slider, "ArrowLeft");
        expect(idle().idleHideSeconds).toBe(119);
        // The slider dropped the half-typed value.
        expect(delay()).toHaveValue(119);
    });

    it("sets the card's position, bounce and simplified parts", async () => {
        renderApp(<IdleModeSection />);
        await userEvent.click(radio("Card position", "Top left"));
        expect(idle().idleCard.position).toBe("top-left");
        expect(radio("Card position", "Top left")).toHaveClass("settings-position__cell--selected");

        expect(radio("Bounce speed", "Fast")).toBeDisabled();
        await userEvent.click(box("Bounce around the screen"));
        // A bouncing card has no position.
        expect(radio("Card position", "Center")).toBeDisabled();
        await userEvent.click(radio("Bounce speed", "Fast"));
        expect(idle().idleCard).toMatchObject({ bounce: true, bounceSpeed: "fast" });

        for (const name of ["No cover art", "No title", "No artist name", "No “playing from”", "No controls", "No progress bar"]) {
            await userEvent.click(box(name));
        }
        expect(idle().idleCard).toMatchObject({ hideCover: true, hideTitle: true, hideArtist: true, hideSource: true, hideControls: true, hideProgress: true });
        await userEvent.click(box("Unblur the background"));
        await userEvent.click(box("Remove the background darkening"));
        expect(idle().idleCard).toMatchObject({ unblurBackground: true, undimBackground: true });
        await userEvent.click(box("Hide the Now Playing card"));
        expect(box("No title")).toBeDisabled();
    });

    it("explains what the idle visualizer does to the card and background", async () => {
        renderApp(<IdleModeSection />);
        expect(radio("Visualizer size", "Large")).toBeDisabled();
        await userEvent.click(box("Show the visualizer (CPU intensive)"));
        expect(idle().idleVisualizer.enabled).toBe(true);
        expect(screen.getByText("Kept blurred and dimmed while the visualizer shows.")).toBeInTheDocument();
        expect(box("Unblur the background")).toBeDisabled();
        expect(screen.getByText("The card moves above the visualizer (inside the ring for Radial).")).toBeInTheDocument();

        // Bouncing inside the radial ring.
        act(() => setVisualizerOption({ style: "radial" }));
        await userEvent.click(box("Bounce around the screen"));
        expect(screen.getByText("The card stays inside the ring.")).toBeInTheDocument();

        await userEvent.click(radio("Visualizer size", "Large"));
        expect(idle().idleVisualizer.size).toBe("large");
        expect(screen.getByText("The visualizer fills the page and the card is hidden.")).toBeInTheDocument();
        expect(box("Hide the Now Playing card")).toBeDisabled();
        expect(box("Bounce around the screen")).toBeDisabled();
    });
});

describe("IdlePreview", () => {
    const frame = () => screen.getByRole("img", { name: "Preview of the Player page while idle" });

    it("shows a stand-in song when the library has none to show", async () => {
        useLibraryStore.getState().addTracks([track({ id: "untitled", title: "", artist: "X", duration: 10 })]);
        render(<IdlePreview />);
        await vi.waitFor(() => expect(frame()).toHaveTextContent("Song Title"));
        expect(frame()).toHaveTextContent("Artist Name");
        expect(document.querySelector(".idle-preview__default-backdrop")).not.toBeNull();
        expect(screen.queryByRole("button", { name: "Try another song" })).toBeNull();
    });

    it("picks a library song with a cover, and another one on request", async () => {
        useLibraryStore.getState().addTracks([
            track({ id: "bare1", title: "No Cover", artist: "A", duration: 10 }),
            track({ id: "p1", title: "One", artist: "A", duration: 10 }),
            track({ id: "p2", title: "Two", artist: "B", duration: 10 }),
            track({ id: "nolen", title: "Short", artist: "C", duration: 0 }),
        ]);
        render(<IdlePreview />);
        await vi.waitFor(() => expect(frame()).toHaveTextContent(/One|Two/));
        const first = frame().textContent!.includes("One") ? "One" : "Two";
        const other = first === "One" ? "Two" : "One";
        expect(frame()).not.toHaveTextContent("No Cover");
        expect(document.querySelector(".player-page__backdrop")).toHaveAttribute("style", expect.stringContaining(".mp3.jpg"));

        await userEvent.click(screen.getByRole("button", { name: "Try another song" }));
        await vi.waitFor(() => expect(frame()).toHaveTextContent(other));
        expect(frame()).toHaveTextContent("Playing from All Songs");
    });

    it("keeps the song when no other one has a cover", async () => {
        useLibraryStore.getState().addTracks([track({ id: "solo", title: "Solo", artist: "A", duration: 10 }), track({ id: "bare2", title: "Plain", artist: "A", duration: 10 })]);
        render(<IdlePreview />);
        await vi.waitFor(() => expect(frame()).toHaveTextContent("Solo"));
        await userEvent.click(screen.getByRole("button", { name: "Try another song" }));
        await act(async () => {});
        expect(frame()).toHaveTextContent("Solo");
    });

    it("scales the window to fit and follows the current idle settings", async () => {
        window.innerWidth = 960;
        window.innerHeight = 600;
        render(<IdlePreview />);
        await vi.waitFor(() => expect(frame()).toHaveTextContent("Song Title"));
        expect(frame()).toHaveStyle({ width: "480px", height: "300px" });
        act(() => {
            window.innerHeight = 800;
            window.dispatchEvent(new Event("resize"));
        });
        expect(frame()).toHaveStyle({ height: "400px" });

        expect(document.querySelector(".player-page")).toHaveClass("player-page--idle");
        expect(document.querySelector(".player-page__viz")).toBeNull();
        act(() => setIdleVisualizerOption({ enabled: true }));
        expect(document.querySelector(".player-page__viz")).toHaveClass("player-page__viz--band", "player-page__viz--visible");
        window.innerWidth = 1024;
        window.innerHeight = 768;
    });

    it("bounces the card when the setting is on", async () => {
        vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
        useIdleSettingStore.setState({ idleCard: { ...DEFAULT_IDLE_CARD, bounce: true } });
        render(<IdlePreview />);
        await vi.waitFor(() => expect(document.querySelector<HTMLElement>(".player")?.style.translate).toBeTruthy());
    });

    it("stops looking when closed before a cover loads", async () => {
        let release!: (value: string) => void;
        onInvoke("get_track_artwork", () => new Promise(resolve => (release = resolve)));
        useLibraryStore.getState().addTracks([track({ id: "slow", title: "Slow", artist: "A", duration: 10 })]);
        const { unmount } = render(<IdlePreview />);
        await vi.waitFor(() => expect(release).toBeDefined());
        unmount();
        await act(async () => release("/cache/slow.jpg"));
    });
});
