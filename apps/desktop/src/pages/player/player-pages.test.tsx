import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../../enums/PlaybackState";
import { DEFAULT_IDLE_CARD, DEFAULT_VISUALIZER } from "../../settings";
import { loadCollections, useCollectionsStore } from "../../stores/collections-store";
import { useLibraryStore } from "../../stores/library-store";
import { setIdleCardOption, setIdleVisualizerOption, setVisualizerOption, useIdleModeStore, useIdleSettingStore, useNavigationStore, useVisualizerSettingStore } from "../../stores/ui-store";
import { playlist, resetStore, track } from "../../test/fixtures";
import { mockLayout } from "../../test/layout";
import { memoryUserLibraryStore } from "../../test/memory-store";
import { renderApp } from "../../test/render";
import { sessionMock } from "../../test/session-mock";
import { onInvoke } from "../../test/tauri";
import { VisualizerPage } from "../visualizer/VisualizerPage";
import { PlayerPage } from "./PlayerPage";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

// The live source listens to the audio engine; the pages only need to hand it on.
const listeners = vi.hoisted(() => new Set<unknown>());
vi.mock("../../visualizer/use-live-frames", () => ({
    useLiveFrames: () => (listener: unknown) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
}));

const songs = [track({ id: "a", title: "Alpha", artist: "Band" }), track({ id: "b", title: "Beta" })];
const library = { kind: "library", name: "All Songs" } as const;

let restore: () => void;
beforeEach(async () => {
    restore = mockLayout();
    listeners.clear();
    sessionMock.reset();
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    resetStore(useIdleModeStore);
    useIdleSettingStore.setState({ idleCard: DEFAULT_IDLE_CARD, idleVisualizer: { enabled: false, size: "small" } });
    useVisualizerSettingStore.setState({ visualizer: DEFAULT_VISUALIZER });
    useLibraryStore.getState().addTracks(songs);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    onInvoke("get_track_artwork", (args: { path: string }) => `/cache/${args.path.split("/").pop()}.jpg`);
    await loadCollections(memoryUserLibraryStore({ playlists: [playlist("p", ["a", "b"], { name: "Mix" })], likedTracks: [] }).store);
});
afterEach(() => {
    restore();
    vi.restoreAllMocks();
});

const card = () => screen.getByLabelText("Now Playing");
const playerPage = () => document.querySelector(".player-page")!;
const idle = (active: boolean) => act(() => useIdleModeStore.setState({ active }));

describe("PlayerPage", () => {
    it("shows the playing song over its blurred cover, with controls and the queue", async () => {
        const { controller } = renderApp(<PlayerPage />);
        expect(document.querySelector(".player-page__backdrop")).toBeNull();
        await act(() => controller.playSource(library, songs, 0));
        expect(card()).toHaveTextContent("Alpha");
        expect(card()).toHaveTextContent("Playing from All Songs · 1 of 2");
        await vi.waitFor(() => expect(document.querySelector(".player-page__backdrop")).toHaveAttribute("style", expect.stringContaining("a.mp3.jpg")));
        // The queue starts folded away.
        expect(document.querySelector(".queue")).toHaveClass("queue--hidden");
        expect(screen.getByText("Beta")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Pause" }));
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED));
        expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    });

    it("shows a playlist's current name after it's renamed", async () => {
        const { controller } = renderApp(<PlayerPage />);
        await act(() => controller.playSource({ kind: "playlist", id: "p", name: "Mix" }, songs, 1));
        expect(card()).toHaveTextContent("Playing from Mix · 2 of 2");
        act(() => useCollectionsStore.setState(state => ({ playlists: state.playlists.map(p => ({ ...p, name: "Renamed" })) })));
        expect(card()).toHaveTextContent("Playing from Renamed · 2 of 2");
        // A playlist that's gone keeps the name it started with.
        act(() => useCollectionsStore.setState({ playlists: [] }));
        expect(card()).toHaveTextContent("Playing from Mix · 2 of 2");
    });

    it("toggles the queue, and folds it away while idle without forgetting it", async () => {
        const { controller } = renderApp(<PlayerPage />);
        await act(() => controller.playSource(library, songs, 0));
        const queue = document.querySelector(".queue")!;
        await userEvent.click(screen.getByRole("button", { name: "Toggle queue" }));
        expect(queue).not.toHaveClass("queue--hidden");
        idle(true);
        expect(queue).toHaveClass("queue--hidden");
        expect(useNavigationStore.getState().queueVisible).toBe(true);
        idle(false);
        expect(queue).not.toHaveClass("queue--hidden");
    });

    it("keeps the idle visualizer mounted while enabled, showing it only while idle", async () => {
        const { controller } = renderApp(<PlayerPage />);
        await act(() => controller.playSource(library, songs, 0));
        expect(document.querySelector(".player-page__viz")).toBeNull();
        act(() => setIdleVisualizerOption({ enabled: true }));
        const viz = document.querySelector(".player-page__viz")!;
        expect(viz).toHaveClass("player-page__viz--band");
        expect(viz).not.toHaveClass("player-page__viz--visible");
        // Not drawing while hidden.
        expect(listeners.size).toBe(0);

        idle(true);
        expect(viz).toHaveClass("player-page__viz--visible");
        expect(listeners.size).toBe(1);
        expect(playerPage()).toHaveClass("player-page--idle", "player-page--viz-band");

        // Beside the radial ring the card becomes a square of cover art.
        act(() => setVisualizerOption({ style: "radial" }));
        expect(viz).toHaveClass("player-page__viz--ring");
        expect(card()).toHaveClass("player--square");
        act(() => setIdleVisualizerOption({ size: "large" }));
        expect(viz).toHaveClass("player-page__viz--full");
    });

    it("hides the card while idle when asked, making it inert", async () => {
        const { controller } = renderApp(<PlayerPage />);
        await act(() => controller.playSource(library, songs, 0));
        act(() => setIdleCardOption({ hideCard: true }));
        expect(card()).not.toHaveAttribute("inert");
        idle(true);
        expect(card()).toHaveAttribute("inert");
        expect(playerPage()).toHaveClass("player-page--card-hidden");
    });

    it("bounces the card while idle and puts it back after", async () => {
        const raf = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
        const { controller } = renderApp(<PlayerPage />);
        await act(() => controller.playSource(library, songs, 0));
        act(() => setIdleCardOption({ bounce: true }));
        expect(card().style.translate).toBe("");
        idle(true);
        expect(playerPage()).toHaveClass("player-page--bounce");
        expect(card().style.translate).not.toBe("");
        expect(raf).toHaveBeenCalled();
        idle(false);
        expect(card().style.translate).toBe("");
    });
});

describe("VisualizerPage", () => {
    const radio = (name: string) => screen.getByRole("radio", { name });

    it("says nothing is playing, then shows the song over its cover", async () => {
        const { controller } = renderApp(<VisualizerPage />);
        expect(screen.getByText("Nothing playing")).toBeInTheDocument();
        expect(document.querySelector(".visualizer-page__backdrop, .player-page__backdrop")).toBeNull();
        expect(listeners.size).toBe(1);

        await act(() => controller.playSource(library, songs, 1));
        expect(screen.getByText("Beta")).toBeInTheDocument();
        expect(screen.getByText("Unknown Artist")).toBeInTheDocument();
        await vi.waitFor(() => expect(document.querySelector(".player-page__backdrop")).toHaveAttribute("style", expect.stringContaining("b.mp3.jpg")));
    });

    it("switches styles, showing the cover inside the radial ring", async () => {
        const { controller } = renderApp(<VisualizerPage />);
        await act(() => controller.playSource(library, songs, 0));
        expect(radio("Spectrum bars")).toHaveAttribute("aria-checked", "true");
        expect(document.querySelector(".visualizer-page")).toHaveClass("visualizer-page--bars");
        expect(document.querySelector(".visualizer-page__ring-cover")).toBeNull();

        await userEvent.click(radio("Radial"));
        expect(useVisualizerSettingStore.getState().visualizer.style).toBe("radial");
        expect(radio("Radial")).toHaveClass("visualizer-page__style--selected");
        expect(radio("Spectrum bars")).toHaveAttribute("aria-checked", "false");
        const ring = document.querySelector(".visualizer-page__ring-cover")!;
        expect(ring).not.toHaveClass("visualizer-page__ring-cover--vinyl");
        const disc = document.querySelector<HTMLElement>(".visualizer-page__disc")!;
        expect(disc.className.split(" ").filter(Boolean)).toEqual(["visualizer-page__disc", "visualizer-page__disc--ccw"]);
        expect(disc.style.getPropertyValue("--spin-seconds")).toBe("15s");

        for (const name of ["Mirrored bars", "Waveform"]) {
            await userEvent.click(radio(name));
            expect(radio(name)).toHaveAttribute("aria-checked", "true");
        }
    });

    it("spins the vinyl cover only while playing", async () => {
        act(() => setVisualizerOption({ style: "radial", vinylCover: true, spinCover: true, spinDirection: "clockwise", spinSeconds: 8 }));
        const { controller } = renderApp(<VisualizerPage />);
        // No cover in the ring without a song.
        expect(document.querySelector(".visualizer-page__ring-cover")).toBeNull();
        await act(() => controller.playSource(library, songs, 0));
        expect(document.querySelector(".visualizer-page__ring-cover")).toHaveClass("visualizer-page__ring-cover--vinyl");
        const disc = () => document.querySelector<HTMLElement>(".visualizer-page__disc")!;
        expect(disc()).toHaveClass("visualizer-page__disc--spin");
        expect(disc()).not.toHaveClass("visualizer-page__disc--ccw", "visualizer-page__disc--paused");
        expect(disc().style.getPropertyValue("--spin-seconds")).toBe("8s");
        await act(() => controller.pause());
        expect(disc()).toHaveClass("visualizer-page__disc--paused");
    });

    it("dims its chrome while idle", () => {
        renderApp(<VisualizerPage />);
        idle(true);
        expect(document.querySelector(".visualizer-page")).toHaveClass("visualizer-page--idle");
    });
});
