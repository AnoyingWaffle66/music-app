/** The app-wide hooks: idle mode, media session, prefetching and shortcuts. */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateTrackArtwork } from "./components/cover-art/CoverArt";
import { PlaybackState } from "./enums/PlaybackState";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { useLibraryStore } from "./stores/library-store";
import { useDialogStore, useIdleModeStore, useIdleSettingStore, useNavigationStore, useToastStore } from "./stores/ui-store";
import { testController } from "./test/controller";
import { flush, resetStore, track } from "./test/fixtures";
import { currentWindow, emitEvent, invokeCalls, onInvoke } from "./test/tauri";
import { useHistoryShortcuts } from "./use-history-shortcuts";
import { useIdleMode } from "./use-idle-mode";
import { useKeyboardShortcuts } from "./use-keyboard-shortcuts";
import { useMediaSession } from "./use-media-session";
import { usePlayerActions } from "./use-player-actions";
import { useServerPrefetch } from "./use-server-prefetch";
import { useLoudnessLibrary, useLoudnessPrefetch } from "./use-loudness-prefetch";
import { useAudioEffectsStore } from "./stores/audio-effects-store";
import { DEFAULT_AUDIO_EFFECTS } from "./settings";

vi.mock("./server/server-session", async () => (await import("./test/session-mock")).sessionMock.module);

const source = { kind: "library", name: "All Songs" } as const;
const songs = ["a", "b", "c"].map(id => track({ id, title: id.toUpperCase(), artist: "Band", duration: 100 }));
let controller: PlaybackControllerDesktop;

beforeEach(() => {
    controller = testController();
    resetStore(useNavigationStore);
    resetStore(useDialogStore);
    resetStore(useLibraryStore);
    useIdleSettingStore.setState({ idleHideEnabled: true, idleHideSeconds: 10 });
});

afterEach(() => vi.useRealTimers());

const key = (key: string, init: KeyboardEventInit = {}, target: EventTarget = window) => {
    const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...init });
    act(() => void target.dispatchEvent(event));
    return event;
};

describe("useIdleMode", () => {
    async function playingOnPlayer() {
        vi.useFakeTimers();
        useNavigationStore.getState().navigate({ name: "player" });
        await controller.playSource(source, songs, 0);
        return renderHook(() => useIdleMode(controller));
    }

    it("turns on after the delay while playing on the Player page", async () => {
        const { result } = await playingOnPlayer();
        expect(result.current).toBe(false);
        act(() => vi.advanceTimersByTime(10_000));
        expect(result.current).toBe(true);
        expect(useIdleModeStore.getState().active).toBe(true);
    });

    it("ends on mouse movement and most keys, but not playback keys", async () => {
        const { result } = await playingOnPlayer();
        act(() => vi.advanceTimersByTime(10_000));
        key("MediaPlayPause");
        expect(result.current).toBe(true);
        key("a");
        expect(result.current).toBe(false);
        act(() => vi.advanceTimersByTime(10_000));
        act(() => void window.dispatchEvent(new MouseEvent("mousemove", { screenX: 5, screenY: 5 })));
        expect(result.current).toBe(false);
        act(() => vi.advanceTimersByTime(10_000));
        // A layout shift under a still cursor isn't movement.
        act(() => void window.dispatchEvent(new MouseEvent("mousemove", { screenX: 5, screenY: 5 })));
        expect(result.current).toBe(true);
        act(() => void window.dispatchEvent(new MouseEvent("mousedown")));
        expect(result.current).toBe(false);
    });

    it("stays idle when paused, but doesn't start counting", async () => {
        const { result } = await playingOnPlayer();
        act(() => vi.advanceTimersByTime(10_000));
        await act(() => controller.pause());
        expect(result.current).toBe(true);
        act(() => void window.dispatchEvent(new WheelEvent("wheel")));
        act(() => vi.advanceTimersByTime(20_000));
        expect(result.current).toBe(false);
    });

    it("is off on other pages, with a dialog open or when disabled", async () => {
        const { result } = await playingOnPlayer();
        act(() => useDialogStore.setState({ dialog: { type: "shortcuts" } as never }));
        act(() => vi.advanceTimersByTime(10_000));
        expect(result.current).toBe(false);
        act(() => useDialogStore.setState({ dialog: null }));
        act(() => useIdleSettingStore.setState({ idleHideEnabled: false }));
        act(() => vi.advanceTimersByTime(10_000));
        expect(result.current).toBe(false);
        act(() => useIdleSettingStore.setState({ idleHideEnabled: true }));
        act(() => useNavigationStore.getState().navigate({ name: "songs" }));
        act(() => vi.advanceTimersByTime(10_000));
        expect(result.current).toBe(false);
    });
});

describe("useMediaSession", () => {
    function mount() {
        const actions = renderHook(() => usePlayerActions(controller)).result.current;
        return renderHook(() => useMediaSession(controller, actions));
    }

    it("tells the OS what's playing, with its cover", async () => {
        onInvoke("get_track_artwork", "/cache/a.jpg");
        onInvoke("media_set_metadata", undefined);
        onInvoke("media_set_playback", undefined);
        mount();
        expect(invokeCalls("media_set_playback")).toEqual([{ state: "stopped", positionSecs: 0 }]);
        await act(() => controller.playSource(source, songs, 0));
        await vi.waitFor(() => expect(invokeCalls("media_set_metadata").length).toBeGreaterThan(0));
        expect(invokeCalls("media_set_metadata").at(-1)).toEqual({ title: "A", artist: "Band", album: null, coverPath: "/cache/a.jpg", durationSecs: 180 });
        expect(invokeCalls("media_set_playback").at(-1)).toEqual({ state: "playing", positionSecs: 0 });

        // Progress ticks aren't sent, but seeks and pauses are.
        const sent = invokeCalls("media_set_playback").length;
        act(() => controller.previewPosition(0.5));
        expect(invokeCalls("media_set_playback")).toHaveLength(sent);
        act(() => controller.previewPosition(60));
        expect(invokeCalls("media_set_playback").at(-1)).toEqual({ state: "playing", positionSecs: 60 });
        await act(() => controller.pause());
        expect(invokeCalls("media_set_playback").at(-1)).toMatchObject({ state: "paused" });

        // A new cover is sent again.
        const metadata = invokeCalls("media_set_metadata").length;
        act(() => invalidateTrackArtwork(songs[0].uri));
        await vi.waitFor(() => expect(invokeCalls("media_set_metadata").length).toBeGreaterThan(metadata));
    });

    it("sends no cover when there's none, and logs failures", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("get_track_artwork", () => Promise.reject("x"));
        onInvoke("media_set_metadata", () => Promise.reject("no session"));
        onInvoke("media_set_playback", () => Promise.reject("no session"));
        mount();
        await act(() => controller.playSource(source, [track({ id: "z", duration: 0 })], 0));
        await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("media metadata")));
        expect(invokeCalls("media_set_metadata")[0]).toMatchObject({ coverPath: null, artist: null });
        expect(error).toHaveBeenCalledWith(expect.stringContaining("media playback"));
        error.mockRestore();
    });

    it("drops metadata for a song that's no longer current", async () => {
        let release!: (v: string) => void;
        onInvoke("get_track_artwork", () => new Promise(r => (release = r)));
        onInvoke("media_set_metadata", undefined);
        onInvoke("media_set_playback", undefined);
        mount();
        await act(() => controller.playSource(source, songs, 0));
        const first = release;
        onInvoke("get_track_artwork", null);
        await act(() => controller.next());
        first("/cache/old.jpg");
        await flush(10);
        expect(invokeCalls("media_set_metadata").map(c => c!.title)).toEqual(["B"]);
    });

    it("follows the OS media keys", async () => {
        onInvoke("get_track_artwork", null);
        onInvoke("media_set_metadata", undefined);
        onInvoke("media_set_playback", undefined);
        const { unmount } = mount();
        await flush();
        await act(() => controller.playSource(source, songs, 0));
        const state = () => controller.getSnapshot().state;

        emitEvent("media-control", { action: "play" });
        emitEvent("media-control", { action: "pause" });
        await vi.waitFor(() => expect(state()).toBe(PlaybackState.PAUSED));
        emitEvent("media-control", { action: "stop" });
        emitEvent("media-control", { action: "play" });
        await vi.waitFor(() => expect(state()).toBe(PlaybackState.PLAYING));
        emitEvent("media-control", { action: "toggle" });
        await vi.waitFor(() => expect(state()).toBe(PlaybackState.PAUSED));
        emitEvent("media-control", { action: "next" });
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("b"));
        emitEvent("media-control", { action: "previous" });
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("a"));
        emitEvent("media-control", { action: "seek", position: 30 });
        await vi.waitFor(() => expect(invokeCalls("seek_file").at(-1)).toEqual({ location: 30 }));
        unmount();
        await flush();
    });
});

describe("useServerPrefetch", () => {
    it("downloads the next two server songs once the queue settles", async () => {
        vi.useFakeTimers();
        onInvoke("server_prefetch", () => Promise.reject("offline"));
        const server = (id: string) => track({ id, uri: `musicserver:${id}.mp3` });
        renderHook(() => useServerPrefetch(controller));
        await act(() => controller.playSource(source, [server("a"), track({ id: "local" }), server("b"), server("c"), server("d")], 0));
        act(() => controller.addToQueue(server("q")));
        act(() => vi.advanceTimersByTime(1500));
        expect(invokeCalls("server_prefetch")).toEqual([{ uris: ["musicserver:q.mp3", "musicserver:b.mp3"] }]);
    });

    it("does nothing without upcoming server songs", () => {
        vi.useFakeTimers();
        renderHook(() => useServerPrefetch(controller));
        act(() => vi.advanceTimersByTime(1500));
        expect(invokeCalls("server_prefetch")).toEqual([]);
    });
});

describe("useHistoryShortcuts", () => {
    beforeEach(() => {
        useNavigationStore.getState().navigate({ name: "songs" });
        useNavigationStore.getState().navigate({ name: "playlists" });
        renderHook(() => useHistoryShortcuts());
    });
    const page = () => useNavigationStore.getState().page.name;

    it("goes back and forward with the mouse side buttons", () => {
        const down = new MouseEvent("mousedown", { button: 3, cancelable: true });
        window.dispatchEvent(down);
        expect(down.defaultPrevented).toBe(true);
        act(() => void window.dispatchEvent(new MouseEvent("mouseup", { button: 3 })));
        expect(page()).toBe("songs");
        act(() => void window.dispatchEvent(new MouseEvent("mouseup", { button: 4 })));
        expect(page()).toBe("playlists");
        act(() => void window.dispatchEvent(new MouseEvent("mouseup", { button: 0 })));
        window.dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
        expect(page()).toBe("playlists");
    });

    it("goes back and forward with Alt+arrows, except while typing or in a dialog", () => {
        key("ArrowLeft", { altKey: true });
        expect(page()).toBe("songs");
        key("ArrowRight", { altKey: true });
        expect(page()).toBe("playlists");
        key("ArrowLeft", { altKey: true, ctrlKey: true });
        key("Home", { altKey: true });
        const input = document.body.appendChild(document.createElement("input"));
        key("ArrowLeft", { altKey: true }, input);
        input.remove();
        useDialogStore.setState({ dialog: { type: "shortcuts" } as never });
        key("ArrowLeft", { altKey: true });
        expect(page()).toBe("playlists");
    });
});

describe("useKeyboardShortcuts", () => {
    function mount() {
        const actions = renderHook(() => usePlayerActions(controller)).result.current;
        renderHook(() => useKeyboardShortcuts(controller, actions));
    }

    it("controls playback", async () => {
        mount();
        await act(() => controller.playSource(source, songs, 0));
        key(" ");
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED));
        key(" ", { repeat: true });
        expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED);
        key("ArrowRight", { ctrlKey: true });
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("b"));
        key("ArrowLeft", { ctrlKey: true });
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("a"));
    });

    it("seeks within the song", async () => {
        mount();
        key("ArrowRight");
        expect(invokeCalls("seek_file")).toEqual([]);
        await act(() => controller.playSource(source, songs, 0));
        act(() => controller.previewPosition(178));
        key("ArrowRight");
        await vi.waitFor(() => expect(invokeCalls("seek_file").at(-1)).toEqual({ location: 180 }));
        act(() => controller.previewPosition(3));
        key("ArrowLeft");
        await vi.waitFor(() => expect(invokeCalls("seek_file").at(-1)).toEqual({ location: 0 }));
    });

    it("changes and mutes the volume", async () => {
        mount();
        await act(() => controller.setVolume(0.5));
        const volume = () => controller.getSnapshot().volume;
        key("ArrowUp", { ctrlKey: true });
        await vi.waitFor(() => expect(volume()).toBe(0.55));
        key("ArrowDown", { ctrlKey: true });
        await vi.waitFor(() => expect(volume()).toBe(0.5));
        key("m");
        await vi.waitFor(() => expect(volume()).toBe(0));
        key("m");
        await vi.waitFor(() => expect(volume()).toBe(0.5));
        key("m");
        await vi.waitFor(() => expect(volume()).toBe(0));
        // Unmuting with nothing remembered (another instance muted it).
        mount();
        key("m");
        await vi.waitFor(() => expect(volume()).toBe(0.5));
    });

    it("toggles fullscreen and the shortcuts list, and leaves fullscreen with Escape", async () => {
        mount();
        key("F11");
        await vi.waitFor(() => expect(currentWindow.setFullscreen).toHaveBeenCalledWith(true));
        key("F11", { repeat: true });
        key("F1");
        expect(useDialogStore.getState().dialog).toMatchObject({ type: "shortcuts" });
        key("F1", { repeat: true });
        key("Escape");
        expect(currentWindow.isFullscreen).toHaveBeenCalledTimes(1);
        // Dialogs swallow player keys.
        key(" ");
        expect(controller.getSnapshot().status).not.toBe("No track selected");
        useDialogStore.setState({ dialog: null });
        currentWindow.isFullscreen.mockResolvedValue(true);
        key("Escape");
        await vi.waitFor(() => expect(currentWindow.setFullscreen).toHaveBeenCalledWith(false));
        currentWindow.isFullscreen.mockResolvedValue(false);
        key("Escape");
    });

    it("focuses search with Ctrl+F or F3, unless a dialog is open", () => {
        mount();
        key("f", { ctrlKey: true });
        expect(useNavigationStore.getState().searchFocusPending).toBe(true);
        useNavigationStore.setState({ searchFocusPending: false });
        useDialogStore.setState({ dialog: { type: "shortcuts" } as never });
        const event = key("F3");
        expect(event.defaultPrevented).toBe(true);
        expect(useNavigationStore.getState().searchFocusPending).toBe(false);
    });

    it("rescans the library with F5", async () => {
        mount();
        const toast = () => useToastStore.getState().toasts[0]?.message;
        key("F5");
        expect(toast()).toBe("Choose a music folder first");
        const scan = vi.fn(async () => {});
        useLibraryStore.setState({ musicFolder: "/m", scan } as never);
        key("F5");
        expect(scan).toHaveBeenCalledWith("/m");
        key("F5", { repeat: true });
        useLibraryStore.setState({ status: "scanning" });
        key("F5");
        expect(scan).toHaveBeenCalledTimes(1);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        useLibraryStore.setState({ status: "ready", scan: vi.fn(async () => Promise.reject("x")) } as never);
        key("F5");
        await vi.waitFor(() => expect(error).toHaveBeenCalled());
        error.mockRestore();
        const { sessionMock } = await import("./test/session-mock");
        useLibraryStore.setState({ source: "server" });
        key("F5");
        expect(toast()).toBe("Rescanning the server's library…");
        await vi.waitFor(() => expect(sessionMock.module.rescanServerLibrary).toHaveBeenCalled());
    });

    it("ignores keys already handled and keys it doesn't know", () => {
        mount();
        const event = new KeyboardEvent("keydown", { key: " ", cancelable: true });
        event.preventDefault();
        window.dispatchEvent(event);
        expect(key("q").defaultPrevented).toBe(false);
    });
});

describe("loudness measuring", () => {
    const normalize = (on: boolean) => act(() => useAudioEffectsStore.setState({ audioEffects: { ...DEFAULT_AUDIO_EFFECTS, normalize: on } }));
    beforeEach(() => {
        vi.useFakeTimers();
        normalize(true);
    });
    afterEach(() => normalize(false));

    it("measures the next two songs once the queue settles", async () => {
        onInvoke("analyze_loudness", () => Promise.reject("busy"));
        renderHook(() => useLoudnessPrefetch(controller));
        await act(() => controller.playSource(source, songs, 0));
        act(() => controller.addToQueue(track({ id: "q", uri: "/m/q.mp3" })));
        act(() => vi.advanceTimersByTime(1499));
        expect(invokeCalls("analyze_loudness")).toEqual([]);
        act(() => vi.advanceTimersByTime(1));
        expect(invokeCalls("analyze_loudness")).toEqual([{ uris: ["/m/q.mp3", songs[1].uri] }]);
    });

    it("measures nothing while normalization is off, or with nothing coming up", async () => {
        normalize(false);
        const { rerender } = renderHook(() => useLoudnessPrefetch(controller));
        await act(() => controller.playSource(source, songs, 0));
        act(() => vi.advanceTimersByTime(5000));
        expect(invokeCalls("analyze_loudness")).toEqual([]);
        await act(() => controller.playSource(source, songs, 2));
        normalize(true);
        rerender();
        act(() => vi.advanceTimersByTime(5000));
        expect(invokeCalls("analyze_loudness")).toEqual([]);
    });

    it("measures the whole library in the background once it settles, again when it changes", () => {
        onInvoke("analyze_library", null);
        useLibraryStore.setState({ tracks: songs });
        renderHook(() => useLoudnessLibrary());
        act(() => vi.advanceTimersByTime(2999));
        expect(invokeCalls("analyze_library")).toEqual([]);
        act(() => vi.advanceTimersByTime(1));
        expect(invokeCalls("analyze_library")).toEqual([{ uris: songs.map(song => song.uri) }]);
        act(() => useLibraryStore.setState({ tracks: songs.slice(0, 1) }));
        act(() => vi.advanceTimersByTime(3000));
        expect(invokeCalls("analyze_library")).toHaveLength(2);
    });

    it("doesn't measure the library while off or empty, and logs a failure", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("analyze_library", () => Promise.reject("no space"));
        renderHook(() => useLoudnessLibrary());
        act(() => vi.advanceTimersByTime(5000));
        normalize(false);
        act(() => useLibraryStore.setState({ tracks: songs }));
        act(() => vi.advanceTimersByTime(5000));
        expect(invokeCalls("analyze_library")).toEqual([]);
        normalize(true);
        act(() => vi.advanceTimersByTime(3000));
        await flush();
        expect(error).toHaveBeenCalledWith("Failed to start measuring the library: no space");
        error.mockRestore();
    });
});
