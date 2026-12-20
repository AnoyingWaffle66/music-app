/** Small modules: sources, the context menu guard, library hooks and helpers. */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoHideScrollbar } from "./components/queue/use-auto-hide-scrollbar";
import { legacyTrackIds, scanMusicFolder } from "./music-library";
import { disableNativeContextMenu } from "./native-behavior";
import { useLiveFrames } from "./visualizer/use-live-frames";
import { useOnlineSearch } from "./online/use-online-search";
import { playlistSource } from "./playback-sources";
import { useAlbum, useAlbums, useArtist, useArtists } from "./stores/browse";
import { useLibraryStore } from "./stores/library-store";
import { testController } from "./test/controller";
import { resetStore, track } from "./test/fixtures";
import { queryWrapper } from "./test/render";
import { PlaybackProvider } from "./playback-context";
import { invokeCalls, onInvoke } from "./test/tauri";

vi.mock("./server/server-session", async () => (await import("./test/session-mock")).sessionMock.module);

afterEach(() => vi.useRealTimers());

describe("playback sources and the music folder", () => {
    it("names a playlist source and asks the backend", async () => {
        expect(playlistSource({ id: "p", name: "Mix" } as never)).toEqual({ kind: "playlist", id: "p", name: "Mix" });
        onInvoke("scan_music_folder", []);
        onInvoke("legacy_track_ids", { a: "b" });
        expect(await scanMusicFolder("/m")).toEqual([]);
        expect(await legacyTrackIds(["a"])).toEqual({ a: "b" });
        expect(invokeCalls("scan_music_folder")).toEqual([{ path: "/m" }]);
    });
});

describe("disableNativeContextMenu", () => {
    it("blocks the WebView's menu except in text fields", () => {
        disableNativeContextMenu();
        const fire = (el: Element) => {
            document.body.appendChild(el);
            const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
            el.dispatchEvent(event);
            el.remove();
            return event.defaultPrevented;
        };
        expect(fire(document.createElement("div"))).toBe(true);
        expect(fire(document.createElement("input"))).toBe(false);
        const off = document.createElement("div");
        off.setAttribute("contenteditable", "false");
        expect(fire(off)).toBe(true);
    });
});

describe("browse hooks", () => {
    it("groups the library into albums and artists", () => {
        resetStore(useLibraryStore);
        useLibraryStore.setState({
            tracks: [track({ id: "1", title: "One", album: "First", artist: "Band" }), track({ id: "2", title: "Two", album: "First", artist: "Band" })],
        });
        const albums = renderHook(() => useAlbums()).result.current;
        expect(albums).toHaveLength(1);
        expect(renderHook(() => useAlbum(albums[0].key)).result.current?.tracks).toHaveLength(2);
        expect(renderHook(() => useAlbum("nope")).result.current).toBeNull();
        const artists = renderHook(() => useArtists()).result.current;
        expect(artists.map(a => a.name)).toEqual(["Band"]);
        expect(renderHook(() => useArtist(artists[0].key)).result.current.songs).toHaveLength(2);
    });
});

describe("useAutoHideScrollbar", () => {
    it("shows the scrollbar while scrolling and hides it after a pause", () => {
        vi.useFakeTimers();
        const el = document.createElement("div");
        const { result, unmount } = renderHook(() => useAutoHideScrollbar({ current: el }, "scrolling", 500));
        result.current();
        expect(el).toHaveClass("scrolling");
        vi.advanceTimersByTime(400);
        result.current();
        vi.advanceTimersByTime(400);
        expect(el).toHaveClass("scrolling");
        vi.advanceTimersByTime(100);
        expect(el).not.toHaveClass("scrolling");
        result.current();
        unmount();
        renderHook(() => useAutoHideScrollbar({ current: null }, "x", 1)).unmount();
    });
});

describe("useLiveFrames", () => {
    it("makes one frame source per controller", () => {
        const controller = testController();
        const wrapper = ({ children }: { children: React.ReactNode }) => <PlaybackProvider value={{ controller, actions: {} as never }}>{children}</PlaybackProvider>;
        const { result, rerender } = renderHook(() => useLiveFrames(), { wrapper });
        const first = result.current;
        rerender();
        expect(result.current).toBe(first);
    });
});

describe("useOnlineSearch", () => {
    const results = [{ recordingId: "r", title: "Song" }];

    it("waits for typing to stop, then searches", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        onInvoke("online_search", results);
        const { result, rerender } = renderHook(({ q }) => useOnlineSearch(q), { initialProps: { q: "s" }, wrapper: queryWrapper() });
        expect(result.current).toMatchObject({ active: false, results: [], pending: false });
        rerender({ q: "  Song " });
        expect(result.current).toMatchObject({ active: true, pending: true });
        await act(() => vi.advanceTimersByTimeAsync(350));
        await vi.waitFor(() => expect(result.current).toMatchObject({ results, pending: false, error: null }));
        expect(invokeCalls("online_search")).toEqual([{ query: "Song", source: null }]);
    });

    it("searches the picked source, without showing another source's results meanwhile", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const deezer = [{ recordingId: "d", title: "Song", source: "deezer" }];
        const brainz = [{ recordingId: "m", title: "Song", source: "musicbrainz" }];
        let release!: () => void;
        onInvoke("online_search", ({ source }: { source: string | null }) =>
            source === "musicbrainz" ? new Promise(resolve => (release = () => resolve(brainz))) : deezer,
        );
        const { result, rerender } = renderHook(({ source }) => useOnlineSearch("Song", source), {
            initialProps: { source: null as "deezer" | "musicbrainz" | null },
            wrapper: queryWrapper(),
        });
        await act(() => vi.advanceTimersByTimeAsync(350));
        await vi.waitFor(() => expect(result.current.results).toEqual(deezer));
        rerender({ source: "musicbrainz" });
        await vi.waitFor(() => expect(invokeCalls("online_search").at(-1)).toEqual({ query: "Song", source: "musicbrainz" }));
        expect(result.current).toMatchObject({ results: [], pending: true });
        release();
        await vi.waitFor(() => expect(result.current.results).toEqual(brainz));
    });

    it("shows a failure and retries, but treats a superseded search as pending", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        onInvoke("online_search", () => Promise.reject({ kind: "network", message: "offline" }));
        const { result } = renderHook(() => useOnlineSearch("abc"), { wrapper: queryWrapper() });
        await act(() => vi.advanceTimersByTimeAsync(350));
        await vi.waitFor(() => expect(result.current.error).toEqual({ kind: "network", message: "offline" }));
        onInvoke("online_search", () => Promise.reject({ kind: "superseded", message: "x" }));
        act(() => result.current.retry());
        await vi.waitFor(() => expect(result.current).toMatchObject({ error: null, pending: true }));
    });
});
