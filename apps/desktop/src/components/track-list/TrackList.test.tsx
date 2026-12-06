import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRestoreStore } from "../../deleted-song-actions";
import { PlaybackState } from "../../enums/PlaybackState";
import { useDownloadStore } from "../../online/download-store";
import { useOfflineStore } from "../../server/offline-playlists";
import { useLibraryStore } from "../../stores/library-store";
import { useNavigationStore } from "../../stores/ui-store";
import { resetStore, track } from "../../test/fixtures";
import { mockLayout } from "../../test/layout";
import { renderApp } from "../../test/render";
import { onInvoke } from "../../test/tauri";
import { TrackList, type TrackListRow } from "./TrackList";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const songs = [track({ id: "a", title: "Alpha", artist: "Band", album: "LP", duration: 61 }), track({ id: "b", title: "Beta" }), track({ id: "c", title: "Gamma", uri: "musicserver:c.mp3" })];
const rows = (list = songs): TrackListRow[] => list.map(t => ({ key: t.id, track: t }));
const deleted = { ...track({ id: "d", title: "Gone", artist: "Old", album: "Was", duration: 30 }), deletedAt: "x" };

let restore: () => void;
beforeEach(() => {
    restore = mockLayout(800, 600);
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    useLibraryStore.setState({ musicFolder: "/m" });
    useRestoreStore.setState({ restoring: {} });
    useDownloadStore.setState({ jobs: {} });
    onInvoke("get_track_artwork", null);
});
afterEach(() => restore());

function list(props: Partial<Parameters<typeof TrackList>[0]> = {}) {
    const onPlay = vi.fn();
    const getMenuItems = vi.fn(() => [{ label: "Extra", onSelect: () => {} }]);
    const result = renderApp(<TrackList rows={rows()} emptyMessage="No songs" onPlay={onPlay} getMenuItems={getMenuItems} {...props} />);
    return { ...result, onPlay, getMenuItems };
}

describe("TrackList", () => {
    it("shows the empty message", () => {
        list({ rows: [] });
        expect(screen.getByText("No songs")).toBeInTheDocument();
    });

    it("lists songs with their details", () => {
        list();
        expect(screen.getByText("Alpha")).toBeInTheDocument();
        expect(screen.getByText("Band")).toBeInTheDocument();
        expect(screen.getByText("LP")).toBeInTheDocument();
        expect(screen.getByText("1:01")).toBeInTheDocument();
        expect(screen.getAllByText("Unknown Artist")).toHaveLength(2);
    });

    it("plays with the button or a double-click, and toggles the current song", async () => {
        const { onPlay, controller } = list();
        await userEvent.click(screen.getByRole("button", { name: "Play Beta" }));
        expect(onPlay).toHaveBeenCalledWith(1);
        await userEvent.dblClick(screen.getByText("Alpha"));
        expect(onPlay).toHaveBeenCalledWith(0);

        await act(() => controller.playSource({ kind: "library", name: "All" }, songs, 0));
        onPlay.mockClear();
        expect(screen.getByText("Alpha").closest(".track-list__row")).toHaveAttribute("aria-current", "true");
        await userEvent.click(screen.getByRole("button", { name: "Pause Alpha" }));
        await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(PlaybackState.PAUSED));
        await userEvent.dblClick(screen.getByText("Alpha"));
        expect(onPlay).not.toHaveBeenCalled();
    });

    it("opens a menu from the button or a right-click, with Play first", async () => {
        const { onPlay, getMenuItems } = list();
        const more = screen.getByRole("button", { name: "More options for Alpha" });
        await userEvent.click(more);
        expect(screen.getAllByRole("menuitem").map(i => i.textContent)).toEqual(["Play", "Extra"]);
        expect(getMenuItems).toHaveBeenCalledWith(expect.objectContaining({ key: "a" }));
        expect(more).toHaveAttribute("aria-expanded", "true");
        // The button toggles.
        await userEvent.click(more);
        expect(screen.queryByRole("menu")).toBeNull();

        fireEvent.contextMenu(screen.getByText("Beta"));
        await userEvent.click(screen.getByRole("menuitem", { name: "Play" }));
        expect(onPlay).toHaveBeenCalledWith(1);
    });

    it("closes the menu when the list changes or scrolls", async () => {
        const { rerender, onPlay, getMenuItems } = list();
        fireEvent.contextMenu(screen.getByText("Beta"));
        fireEvent.scroll(document.querySelector(".track-list__scroll")!);
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.contextMenu(screen.getByText("Beta"));
        rerender(<TrackList rows={rows(songs.slice(1))} emptyMessage="x" onPlay={onPlay} getMenuItems={getMenuItems} />);
        expect(screen.queryByRole("menu")).toBeNull();
    });

    it("shows unavailable, deleted and not-downloaded songs, and headings", () => {
        useOfflineStore.setState({ available: new Set() });
        list({
            rows: [
                { key: "x", track: null },
                { key: "h", track: null, heading: "Deleted songs" },
                { key: "d", track: null, deleted },
                { key: "d2", track: null, deleted: { ...deleted, id: "d2", artist: undefined } },
                { key: "c", track: songs[2] },
            ],
        });
        expect(screen.getByText("Unavailable song")).toBeInTheDocument();
        expect(screen.getByText("No longer in your music folder")).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Deleted songs" })).toBeInTheDocument();
        expect(screen.getByText("Deleted · Old")).toBeInTheDocument();
        expect(screen.getByText("Deleted")).toBeInTheDocument();
        expect(screen.getByText("Not saved on this device · Unknown Artist")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Play Unavailable song" })).toBeNull();
        // Headings have no menu; unavailable songs have no Play.
        fireEvent.contextMenu(screen.getByRole("heading"));
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.contextMenu(screen.getByText("Unavailable song"));
        expect(screen.getAllByRole("menuitem").map(i => i.textContent)).toEqual(["Extra"]);
        useOfflineStore.setState({ available: null });
    });

    it("downloads a deleted song again, following its progress", async () => {
        onInvoke("online_match", { recordingId: "rec", title: "Gone" });
        onInvoke("start_download", "job");
        list({ rows: [{ key: "d", track: null, deleted }] });
        await userEvent.click(screen.getByRole("button", { name: "Download “Gone” again" }));
        await vi.waitFor(() => expect(useRestoreStore.getState().restoring.d).toBe("rec"));
        expect(screen.getByTitle("Downloading…")).toBeInTheDocument();
        const job = { track: { recordingId: "rec" } as never, jobId: "j", error: null, candidates: [] };
        act(() => useDownloadStore.setState({ jobs: { rec: { ...job, state: "downloading", progress: 0.42 } } }));
        expect(screen.getByTitle("Downloading… 42%")).toBeInTheDocument();
        act(() => useDownloadStore.setState({ jobs: { rec: { ...job, state: "failed", progress: null, error: "403" } } }));
        expect(screen.getByRole("button", { name: "Download failed: 403. Retry" })).toBeInTheDocument();
        act(() => useDownloadStore.setState({ jobs: { rec: { ...job, state: "failed", progress: null, error: null } } }));
        expect(screen.getByRole("button", { name: "Download failed: unknown error. Retry" })).toBeInTheDocument();
        act(() => useDownloadStore.setState({ jobs: { rec: { ...job, state: "needsChoice", progress: null } } }));
        await userEvent.click(screen.getByRole("button", { name: "Choose a video on the Downloads page" }));
        expect(useNavigationStore.getState().page).toEqual({ name: "downloads" });
    });

    it("reorders by dragging, only within the reorderable rows", () => {
        const onReorder = vi.fn();
        list({ onReorder, reorderableCount: 2 });
        const rowOf = (title: string) => screen.getByText(title).closest(".track-list__row")!;
        expect(rowOf("Alpha")).toHaveClass("track-list__row--reorderable");
        expect(rowOf("Gamma")).not.toHaveClass("track-list__row--reorderable");
        fireEvent.contextMenu(screen.getByText("Beta"));
        fireEvent.pointerDown(rowOf("Alpha"), { button: 0, clientY: 10 });
        expect(screen.queryByRole("menu")).toBeNull();
        act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: 200 })));
        expect(rowOf("Alpha")).toHaveClass("track-list__row--dragging");
        expect(document.querySelector(".track-list__drop-indicator")).not.toBeNull();
        act(() => void window.dispatchEvent(new MouseEvent("pointerup")));
        expect(onReorder).toHaveBeenCalledWith(0, 1);
    });

    // Known bug, see docs/test-findings.md (same as the queue's).
    it.fails("closes a reorderable row's menu with its More options button", async () => {
        list({ onReorder: () => {} });
        const more = screen.getByRole("button", { name: "More options for Alpha" });
        await userEvent.click(more);
        await userEvent.click(more);
        expect(screen.queryByRole("menu")).toBeNull();
    });

    it("scrolls with the page around it", () => {
        function InPage() {
            const ref = useRef<HTMLDivElement>(null);
            return (
                <div ref={ref} data-testid="page">
                    <h1>Header</h1>
                    <TrackList rows={rows()} emptyMessage="x" onPlay={() => {}} getMenuItems={() => []} scrollParentRef={ref} />
                </div>
            );
        }
        renderApp(<InPage />);
        expect(document.querySelector(".track-list--in-page")).not.toBeNull();
        fireEvent.contextMenu(screen.getByText("Beta"));
        expect(screen.getByRole("menu")).toBeInTheDocument();
        fireEvent.scroll(screen.getByTestId("page"));
        expect(screen.queryByRole("menu")).toBeNull();
        expect(within(screen.getByTestId("page")).getByText("Alpha")).toBeInTheDocument();
    });
});
