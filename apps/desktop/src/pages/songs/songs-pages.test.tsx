import type { OnlineTrack } from "@music/shared-types";
import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../../enums/PlaybackState";
import { useDownloadStore } from "../../online/download-store";
import { usePreviewStore } from "../../online/preview-player";
import type { OnlineSearch } from "../../online/use-online-search";
import { useDeletedSongsStore } from "../../stores/deleted-songs-store";
import { useLibraryStore } from "../../stores/library-store";
import { useNavigationStore } from "../../stores/ui-store";
import { resetStore, track } from "../../test/fixtures";
import { mockLayout } from "../../test/layout";
import { renderApp } from "../../test/render";
import { sessionMock } from "../../test/session-mock";
import { dialogOpen, invokeCalls, onInvoke } from "../../test/tauri";
import { useRedownloadStore } from "../../track-edit-actions";
import { OnlineResults } from "./OnlineResults";
import { PreviewCover } from "./PreviewCover";
import { RedownloadList } from "./RedownloadList";
import { useSearchStore } from "./search-store";
import { SongsPage } from "./SongsPage";
import { SourcePicker } from "./SourcePicker";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const songs = [track({ id: "a", title: "Alpha", artist: "Band", album: "LP" }), track({ id: "b", title: "Beta", artist: "Other" })];
const result = (id: string, fields: Partial<OnlineTrack> = {}) =>
    ({ recordingId: id, title: `Song ${id}`, artistCredit: "Artist", artists: [{ name: "Artist" }], isrc: null, lengthMs: 200_000, source: "deezer", release: { title: "Album", date: "2020-05-01" }, coverUrl: null, previewUrl: null, ...fields }) as OnlineTrack;
const search = (fields: Partial<OnlineSearch> = {}): OnlineSearch => ({ active: true, results: [], pending: false, error: null, retry: vi.fn(), ...fields });

let restore: () => void;
beforeEach(() => {
    restore = mockLayout();
    sessionMock.reset();
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    useSearchStore.setState({ query: "", view: null });
    useDownloadStore.setState({ jobs: {} });
    useRedownloadStore.setState({ jobs: {} });
    useDeletedSongsStore.setState({ songs: [], byId: new Map() });
    usePreviewStore.setState({ playingId: null, loading: false, progress: 0 });
    onInvoke("get_track_artwork", null);
});
afterEach(() => restore());

describe("SongsPage", () => {
    it("lists the library and plays from it", async () => {
        useLibraryStore.setState({ musicFolder: "/m", status: "ready" });
        useLibraryStore.getState().addTracks(songs);
        const { controller } = renderApp(<SongsPage />);
        expect(screen.getByText("2 songs")).toBeInTheDocument();
        await userEvent.dblClick(screen.getByText("Beta"));
        await vi.waitFor(() => expect(controller.queue.getSource()).toEqual({ kind: "library", name: "All Songs" }));
        expect(controller.queue.getCurrentTrack()?.id).toBe("b");
    });

    it("searches the library, playing a result on its own", async () => {
        useLibraryStore.setState({ musicFolder: "/m", status: "ready" });
        useLibraryStore.getState().addTracks(songs);
        const { controller } = renderApp(<SongsPage />);
        await userEvent.type(screen.getByLabelText("Search songs"), "band lp");
        expect(await screen.findByText("1 result")).toBeInTheDocument();
        expect(screen.queryByText("Beta")).toBeNull();
        await userEvent.dblClick(screen.getByText("Alpha"));
        await vi.waitFor(() => expect(controller.queue.getSource()).toEqual({ kind: "search", name: "Search" }));
    });

    it("lists deleted songs under their own heading, with their menu", async () => {
        useLibraryStore.setState({ musicFolder: "/m", status: "ready" });
        useLibraryStore.getState().addTracks(songs);
        const deleted = { ...track({ id: "d", title: "Gone" }), deletedAt: "x" };
        useDeletedSongsStore.setState({ songs: [deleted], byId: new Map([["d", deleted]]) });
        renderApp(<SongsPage />);
        expect(screen.getByText("2 songs · 1 deleted")).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Deleted songs" })).toBeInTheDocument();
        fireEvent.contextMenu(screen.getByText("Gone"));
        expect(screen.getAllByRole("menuitem").map(i => i.textContent)).toEqual(["Download again", "Search online…", "Remove from Deleted songs"]);
        fireEvent.keyDown(document, { key: "Escape" });
        fireEvent.contextMenu(screen.getByText("Alpha"));
        expect(screen.getByRole("menuitem", { name: "Delete from library…" })).toBeInTheDocument();
    });

    it("explains an empty list for each situation", () => {
        const { rerender } = renderApp(<SongsPage />);
        const message = (fields: object) => {
            act(() => useLibraryStore.setState(fields));
            rerender(<SongsPage />);
            return document.querySelector(".track-list__empty")?.textContent;
        };
        expect(message({ musicFolder: null })).toBe("Choose a music folder to see your songs.");
        expect(message({ musicFolder: "/m", status: "scanning" })).toBe("Scanning your music folder…");
        expect(message({ status: "error" })).toBe("Couldn't read your music folder.");
        expect(message({ status: "ready" })).toBe("No songs found in your music folder.");
        expect(message({ source: "server", status: "scanning" })).toBe("Loading the server's library…");
        expect(message({ status: "error", error: "timeout" })).toBe("Couldn't load the server's library: timeout");
        expect(message({ status: "ready" })).toContain("The server's library is empty.");
        expect(screen.getByText(/from the server/)).toBeInTheDocument();
        act(() => useLibraryStore.setState({ offline: true }));
        expect(screen.getByText(/server offline, saved songs only/)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /folder/ })).toBeNull();
    });

    it("chooses the music folder", async () => {
        dialogOpen.mockResolvedValueOnce(null);
        renderApp(<SongsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Select music folder" }));
        expect(dialogOpen).toHaveBeenCalled();
        act(() => useLibraryStore.setState({ musicFolder: "/m" }));
        expect(screen.getByRole("button", { name: "Change folder" })).toHaveAttribute("title", "/m");
    });

    it("focuses search when asked from anywhere", () => {
        renderApp(<SongsPage />);
        act(() => useNavigationStore.getState().focusSearch());
        expect(screen.getByLabelText("Search songs")).toHaveFocus();
        expect(useNavigationStore.getState().searchFocusPending).toBe(false);
    });

    it("switches to online results when nothing local matches, and back", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        onInvoke("online_search", [result("r1")]);
        useLibraryStore.setState({ musicFolder: "/m", status: "ready" });
        useLibraryStore.getState().addTracks(songs);
        renderApp(<SongsPage />);
        await userEvent.type(screen.getByLabelText("Search songs"), "zzz");
        await act(() => vi.advanceTimersByTimeAsync(400));
        expect(await screen.findByText("Song r1")).toBeInTheDocument();
        const tabs = screen.getByRole("tablist", { name: "Search results" });
        expect(within(tabs).getByRole("tab", { name: /Online/ })).toHaveAttribute("aria-selected", "true");
        await userEvent.click(within(tabs).getByRole("tab", { name: /In your library/ }));
        expect(screen.getByText("No songs match your search.")).toBeInTheDocument();
        await userEvent.click(within(tabs).getByRole("tab", { name: /Online/ }));
        expect(screen.getByText("Song r1")).toBeInTheDocument();
        vi.useRealTimers();
    });
});

describe("OnlineResults", () => {
    beforeEach(() => useLibraryStore.setState({ musicFolder: "/m" }));

    it("switches the source, showing the one picked", async () => {
        const onSourceChange = vi.fn();
        const { rerender } = renderApp(
            <OnlineResults search={search({ results: [result("d")] })} source="musicbrainz" onSourceChange={onSourceChange} />,
        );
        // The pick wins over where these (older) results came from.
        expect(screen.getByRole("radio", { name: "MusicBrainz" })).toHaveAttribute("aria-checked", "true");
        await userEvent.click(screen.getByRole("radio", { name: "Deezer" }));
        expect(onSourceChange).toHaveBeenCalledWith("deezer");
        // MusicBrainz picked: no "Deezer had none" note.
        rerender(<OnlineResults search={search({ results: [result("m", { source: "musicbrainz" })] })} source="musicbrainz" onSourceChange={onSourceChange} />);
        expect(screen.getByText("1 results")).toBeInTheDocument();
        rerender(<OnlineResults search={search()} source={null} onSourceChange={onSourceChange} />);
        expect(screen.getAllByRole("radio").map(r => r.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    });

    it("shows the status, the destination and errors", async () => {
        const retry = vi.fn();
        const { rerender } = renderApp(<OnlineResults search={search({ pending: true })} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("Searching…")).toBeInTheDocument();
        expect(screen.getByText("Downloads go to this device's music folder (/m).")).toBeInTheDocument();
        rerender(<OnlineResults search={search()} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("No matches online.")).toBeInTheDocument();
        rerender(<OnlineResults search={search({ error: { kind: "network", message: "offline" }, retry })} source={null} onSourceChange={() => {}} />);
        await userEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(retry).toHaveBeenCalled();
        rerender(<OnlineResults search={search({ results: [result("m", { source: "musicbrainz" })] })} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("1 results (Deezer had none or is unavailable)")).toBeInTheDocument();
        // The toggle shows where the results came from.
        expect(screen.getByRole("radio", { name: "MusicBrainz" })).toHaveAttribute("aria-checked", "true");
        rerender(<OnlineResults search={search({ results: [result("d", { disambiguation: "live" })] })} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("1 results · click a cover to preview")).toBeInTheDocument();
        expect(screen.getByRole("radio", { name: "Deezer" })).toHaveAttribute("aria-checked", "true");
        expect(screen.getByText("live")).toBeInTheDocument();
        expect(screen.getByText("Album · 2020")).toBeInTheDocument();
        expect(screen.getByText("3:20")).toBeInTheDocument();
    });

    it("says where downloads go with a server", () => {
        useLibraryStore.setState({ source: "server" });
        const { rerender } = renderApp(<OnlineResults search={search()} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText(/The server can't be reached/)).toBeInTheDocument();
        act(() => sessionMock.module.useServerSession.setState({ status: { kind: "online" } }));
        rerender(<OnlineResults search={search()} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("Downloads go to the server's library.")).toBeInTheDocument();
        act(() => sessionMock.module.useServerSession.setState({ status: { kind: "offline" } }));
        act(() => useLibraryStore.setState({ musicFolder: null }));
        rerender(<OnlineResults search={search({ results: [result("x")] })} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("Choose a music folder to download songs into.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Choose a music folder first" })).toBeDisabled();
    });

    it("downloads, shows progress, cancels and retries", async () => {
        onInvoke("start_download", "job");
        onInvoke("cancel_download", true);
        renderApp(<OnlineResults search={search({ results: [result("x")] })} source={null} onSourceChange={() => {}} />);
        await userEvent.click(screen.getByRole("button", { name: "Download Song x" }));
        expect(await screen.findByText("Queued")).toBeInTheDocument();
        const job = useDownloadStore.getState().jobs.x;
        const set = (fields: object) => act(() => useDownloadStore.setState({ jobs: { x: { ...job, ...fields } } }));
        set({ state: "preparing" });
        expect(screen.getByText("Setting up…")).toBeInTheDocument();
        set({ state: "downloading", progress: null });
        expect(screen.getByText("Downloading…")).toBeInTheDocument();
        set({ state: "downloading", progress: 0.5 });
        expect(screen.getByText("50%")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Cancel download of Song x" }));
        expect(invokeCalls("cancel_download")).toHaveLength(1);
        set({ state: "failed", error: "403 Forbidden" });
        expect(screen.getByText("403 Forbidden")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Retry download of Song x" }));
        expect(invokeCalls("start_download")).toHaveLength(2);
        set({ state: "failed", error: "x" });
        await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        expect(useDownloadStore.getState().jobs.x).toBeUndefined();
    });

    it("lets the user pick a video when none matched", async () => {
        onInvoke("start_download", "job");
        onInvoke("cancel_download", true);
        const candidate = { url: "https://youtu.be/1", title: "Song x (Official)", channel: "Artist", duration: 205, thumbnailUrl: "t.jpg", score: 0.9 };
        useDownloadStore.setState({ jobs: { x: { track: result("x"), jobId: "j", state: "needsChoice", progress: null, error: null, candidates: [candidate] } } });
        renderApp(<OnlineResults search={search({ results: [result("x")] })} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("No confident match on YouTube — choose a source")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Choose…" }));
        await userEvent.click(screen.getByRole("button", { name: /Song x \(Official\)/ }));
        expect(invokeCalls("start_download").at(-1)).toMatchObject({ sourceUrl: "https://youtu.be/1" });
        act(() => useDownloadStore.setState({ jobs: { x: { track: result("x"), jobId: "j", state: "needsChoice", progress: null, error: null, candidates: [] } } }));
        await userEvent.click(screen.getByRole("button", { name: "Choose…" }));
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("dialog")).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });

    it("plays songs already in the library", async () => {
        useLibraryStore.getState().addTracks([track({ id: "lib", title: "Song x", musicbrainzRecordingId: "x" })]);
        const { controller } = renderApp(<OnlineResults search={search({ results: [result("x", { source: "musicbrainz" })] })} source={null} onSourceChange={() => {}} />);
        expect(screen.getByText("In library")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Play" }));
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PLAYING));
        await userEvent.click(await screen.findByRole("button", { name: "Pause" }));
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED));
        await userEvent.dblClick(screen.getByText("Song x", { selector: ".online-row__name" }));
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PLAYING));
    });

    it("shows ten results at a time", async () => {
        const many = Array.from({ length: 25 }, (_, i) => result(`r${i}`));
        renderApp(<OnlineResults search={search({ results: many })} source={null} onSourceChange={() => {}} />);
        expect(document.querySelectorAll(".online-row")).toHaveLength(10);
        await userEvent.click(screen.getByRole("button", { name: "Show more" }));
        await userEvent.click(screen.getByRole("button", { name: "Show more" }));
        expect(document.querySelectorAll(".online-row")).toHaveLength(25);
        expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    });
});

describe("PreviewCover", () => {
    it("is plain art without a preview, and a preview button with one", async () => {
        const { rerender } = renderApp(<PreviewCover track={result("x")} size={40} />);
        expect(screen.queryByRole("button")).toBeNull();
        rerender(<PreviewCover track={result("x", { previewUrl: "https://p.mp3" })} size={40} />);
        expect(screen.getByRole("button", { name: "Preview Song x" })).toBeInTheDocument();
        act(() => usePreviewStore.setState({ playingId: "x", loading: true, progress: 0 }));
        expect(document.querySelector(".spinner")).not.toBeNull();
        act(() => usePreviewStore.setState({ loading: false, progress: 0.5 }));
        expect(screen.getByRole("button", { name: "Stop preview of Song x" })).toHaveClass("preview-cover--active");
        await userEvent.click(screen.getByRole("button"));
        expect(usePreviewStore.getState().playingId).toBeNull();
        fireEvent.doubleClick(screen.getByRole("button"));
    });
});

describe("SourcePicker", () => {
    const candidates = [
        { url: "https://youtu.be/a", title: "", channel: "", duration: 200, thumbnailUrl: null, score: null },
        { url: "https://youtu.be/b", title: "Close", channel: "C", duration: 208, thumbnailUrl: null, score: null },
        { url: "https://youtu.be/c", title: "Far", channel: "C", duration: 300, thumbnailUrl: null, score: null },
        { url: "https://youtu.be/d", title: "Short", channel: "C", duration: 198, thumbnailUrl: null, score: null },
        { url: "https://youtu.be/e", title: "No length", channel: "C", duration: null, thumbnailUrl: null, score: null },
    ];

    it("lists videos with how far off their length is", async () => {
        const onPick = vi.fn();
        renderApp(<SourcePicker track={result("x", { disambiguation: "remix" })} candidates={candidates} onPick={onPick} onClose={() => {}} />);
        expect(screen.getByText(/Artist · 3:20 · remix/)).toBeInTheDocument();
        expect(screen.getByText("Untitled video")).toBeInTheDocument();
        expect(screen.getByText("exact")).toHaveClass("source-picker__diff--good");
        expect(screen.getByText("+8s")).toHaveClass("source-picker__diff--warn");
        expect(screen.getByText("+1:40")).toHaveClass("source-picker__diff--bad");
        expect(screen.getByText("−2s")).toHaveClass("source-picker__diff--good");
        await userEvent.click(screen.getByRole("button", { name: /Close/ }));
        expect(onPick).toHaveBeenCalledWith("https://youtu.be/b");
    });

    it("accepts a pasted YouTube link", async () => {
        const onPick = vi.fn();
        renderApp(<SourcePicker track={result("x", { lengthMs: null })} candidates={[]} onPick={onPick} onClose={() => {}} />);
        expect(screen.getByText("YouTube returned no videos for this song.")).toBeInTheDocument();
        const input = screen.getByLabelText("YouTube link");
        await userEvent.type(input, "not a link");
        expect(screen.getByRole("button", { name: "Download" })).toBeDisabled();
        fireEvent.submit(input.closest("form")!);
        expect(onPick).not.toHaveBeenCalled();
        await userEvent.clear(input);
        await userEvent.type(input, " https://www.youtube.com/watch?v=1 {Enter}");
        expect(onPick).toHaveBeenCalledWith("https://www.youtube.com/watch?v=1");
    });
});

describe("RedownloadList", () => {
    it("shows re-downloads with their progress, and cancels them", async () => {
        onInvoke("cancel_redownload", undefined);
        useLibraryStore.getState().addTracks([track({ id: "a" })]);
        const { container } = renderApp(<RedownloadList />);
        expect(container).toBeEmptyDOMElement();
        act(() =>
            useRedownloadStore.setState({
                jobs: {
                    a: { trackId: "a", title: "Alpha", phase: "downloading", progress: 0.25 },
                    b: { trackId: "b", title: "Beta", phase: "replacing", progress: null },
                    c: { trackId: "c", title: "Gamma", phase: "preparing", progress: null },
                } as never,
            })
        );
        expect(screen.getByText("25%")).toBeInTheDocument();
        expect(screen.getByText("Replacing…")).toBeInTheDocument();
        expect(screen.getByText("Preparing…")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Cancel re-download of Alpha" }));
        expect(invokeCalls("cancel_redownload")).toEqual([{ trackId: "a" }]);
        expect(screen.queryByRole("button", { name: /Cancel re-download of Beta/ })).toBeNull();
    });
});
