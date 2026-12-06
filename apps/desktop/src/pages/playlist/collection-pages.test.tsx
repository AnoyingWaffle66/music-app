import { act, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogHost } from "../../components/dialogs/DialogHost";
import { useHistoryStore } from "../../server/history-store";
import { useOfflineStore } from "../../server/offline-playlists";
import { loadCollections, useCollectionsStore } from "../../stores/collections-store";
import { useDeletedSongsStore } from "../../stores/deleted-songs-store";
import { useLibraryStore } from "../../stores/library-store";
import { useNavigationStore } from "../../stores/ui-store";
import { answer } from "../../test/dialogs";
import { playlist, resetStore, track } from "../../test/fixtures";
import { mockLayout } from "../../test/layout";
import { memoryUserLibraryStore } from "../../test/memory-store";
import { renderApp } from "../../test/render";
import { sessionMock } from "../../test/session-mock";
import { onInvoke } from "../../test/tauri";
import { CollectionView, HistoryPage, LikedSongsPage, PlaylistPage } from "./CollectionPage";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);
const toggleDownload = vi.hoisted(() => vi.fn());
vi.mock("../../server/offline-playlists", async importOriginal => ({
    ...(await importOriginal<typeof import("../../server/offline-playlists")>()),
    toggleDownload,
}));

const songs = [
    track({ id: "a", title: "Alpha", artist: "Band", duration: 60 }),
    track({ id: "b", title: "Beta", duration: 120 }),
    track({ id: "c", title: "Gamma", duration: 30 }),
];
const deleted = { ...track({ id: "d", title: "Gone" }), deletedAt: "x" };
const titles = () => [...document.querySelectorAll(".track-list__title")].map(el => el.textContent);

let restore: () => void;
beforeEach(async () => {
    restore = mockLayout();
    sessionMock.reset();
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    useLibraryStore.setState({ musicFolder: "/m" });
    useLibraryStore.getState().addTracks(songs);
    useDeletedSongsStore.setState({ songs: [deleted], byId: new Map([["d", deleted]]) });
    toggleDownload.mockClear();
    onInvoke("get_track_artwork", null);
    await loadCollections(
        memoryUserLibraryStore({
            playlists: [playlist("p", ["a", "d", "b", "gone", "c"], { name: "Mix" })],
            likedTracks: [
                { trackId: "a", likedAt: "2026-01-03" },
                { trackId: "b", likedAt: "2026-01-02" },
                { trackId: "d", likedAt: "2026-01-01" },
                { trackId: "zzz", likedAt: "2026-01-00" },
            ],
        }).store
    );
});
afterEach(() => restore());

const page = () =>
    renderApp(
        <>
            <PlaylistPage playlistId="p" />
            <DialogHost />
        </>
    );

describe("PlaylistPage", () => {
    it("lists the songs with deleted ones in their own section", () => {
        page();
        expect(screen.getByText("Mix")).toBeInTheDocument();
        expect(screen.getByText("5 songs · 4 min · 1 deleted · 1 unavailable")).toBeInTheDocument();
        expect(titles()).toEqual(["Alpha", "Beta", "Unavailable song", "Gamma", "Gone"]);
        expect(screen.getByRole("heading", { name: "Deleted songs" })).toBeInTheDocument();
    });

    it("says when the playlist is gone", () => {
        renderApp(<PlaylistPage playlistId="nope" />);
        expect(screen.getByText("This playlist no longer exists.")).toBeInTheDocument();
    });

    it("plays from the top, from a row, or shuffled, skipping unavailable songs", async () => {
        const { controller } = page();
        await userEvent.click(screen.getByRole("button", { name: "Play Mix" }));
        await vi.waitFor(() => expect(controller.queue.getTracks().map(t => t.id)).toEqual(["a", "b", "c"]));
        expect(controller.queue.getSource()).toEqual({ kind: "playlist", id: "p", name: "Mix" });
        await userEvent.dblClick(screen.getByText("Gamma"));
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("c"));
        await userEvent.click(screen.getByTitle("Shuffle Mix"));
        await vi.waitFor(() => expect(controller.getSnapshot().shuffle).toBe(true));
    });

    it("renames by clicking the title", async () => {
        page();
        await userEvent.click(screen.getByRole("button", { name: "Mix" }));
        const input = screen.getByLabelText("Playlist name");
        await userEvent.clear(input);
        await userEvent.type(input, "Road trip{Enter}");
        await vi.waitFor(() => expect(useCollectionsStore.getState().playlists[0].name).toBe("Road trip"));

        // Escape and empty names change nothing.
        await userEvent.click(screen.getByRole("button", { name: "Road trip" }));
        await userEvent.type(screen.getByLabelText("Playlist name"), "zzz{Escape}");
        await userEvent.click(screen.getByRole("button", { name: "Road trip" }));
        await userEvent.clear(screen.getByLabelText("Playlist name"));
        fireEvent.blur(screen.getByLabelText("Playlist name"));
        expect(useCollectionsStore.getState().playlists[0].name).toBe("Road trip");
    });

    it("has a header menu to rename, queue and delete", async () => {
        const { controller } = page();
        await userEvent.click(screen.getByRole("button", { name: "More options for Mix" }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
        expect(screen.getByLabelText("Playlist name")).toHaveFocus();
        await userEvent.keyboard("{Escape}");
        fireEvent.contextMenu(document.querySelector(".collection-header")!);
        expect(screen.getAllByRole("menuitem").map(i => i.textContent)).toEqual(["Play", "Rename", "Add to queue", "Delete"]);
        await userEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
        expect(controller.queue.getPriorityEntries().map(e => e.track.id)).toEqual(["a", "b", "c"]);
        fireEvent.contextMenu(document.querySelector(".collection-header")!);
        await userEvent.click(screen.getByRole("menuitem", { name: "Play" }));
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("a"));
        await userEvent.click(screen.getByRole("button", { name: "More options for Mix" }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
        await answer(true);
        await vi.waitFor(() => expect(useCollectionsStore.getState().playlists).toEqual([]));
    });

    it("moves and removes songs from their menus", async () => {
        page();
        fireEvent.contextMenu(screen.getByText("Alpha"));
        expect(screen.getByRole("menuitem", { name: "Move up" })).toBeDisabled();
        await userEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
        await vi.waitFor(() => expect(titles().slice(0, 2)).toEqual(["Beta", "Alpha"]));
        fireEvent.contextMenu(screen.getByText("Gamma"));
        expect(screen.getByRole("menuitem", { name: "Move down" })).toBeDisabled();
        await userEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
        await vi.waitFor(() => expect(titles().slice(0, 4)).toEqual(["Beta", "Alpha", "Gamma", "Unavailable song"]));
        fireEvent.contextMenu(screen.getByText("Gone"));
        expect(screen.getAllByRole("menuitem").map(i => i.textContent)).toEqual(["Download again", "Search online…", "Remove from this playlist"]);
        await userEvent.click(screen.getByRole("menuitem", { name: "Remove from this playlist" }));
        await vi.waitFor(() => expect(screen.queryByText("Gone")).toBeNull());
        fireEvent.contextMenu(screen.getByText("Alpha"));
        await userEvent.click(screen.getByRole("menuitem", { name: "Remove from this playlist" }));
        await vi.waitFor(() => expect(screen.queryByText("Alpha")).toBeNull());
    });

    it("reorders by dragging, keeping deleted songs where they were", async () => {
        page();
        fireEvent.pointerDown(screen.getByText("Alpha").closest(".track-list__row")!, { button: 0, clientY: 10 });
        act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: 130 })));
        act(() => void window.dispatchEvent(new MouseEvent("pointerup")));
        await vi.waitFor(() => expect(useCollectionsStore.getState().playlists[0].entries.map(e => e.trackId)).toEqual(["d", "b", "a", "gone", "c"]));
    });

    it("filters the songs and focuses the filter on Ctrl+F", async () => {
        page();
        act(() => useNavigationStore.getState().focusSearch());
        const filter = screen.getByLabelText("Search in Mix");
        expect(filter).toHaveFocus();
        await userEvent.type(filter, "band");
        await vi.waitFor(() => expect(titles()).toEqual(["Alpha"]));
        expect(document.querySelector(".track-list__row--reorderable")).toBeNull();
        await userEvent.clear(filter);
        await userEvent.type(filter, "nothing");
        expect(await screen.findByText("No songs match “nothing”.")).toBeInTheDocument();
    });

    it("downloads a playlist's songs to this device with a server", async () => {
        const { rerender } = page();
        expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
        act(() => useLibraryStore.setState({ source: "server" }));
        rerender(<PlaylistPage playlistId="p" />);
        await userEvent.click(screen.getByRole("button", { name: "Download" }));
        expect(toggleDownload).toHaveBeenCalledWith("p");
        act(() => useOfflineStore.setState({ downloaded: new Set(["p"]) }));
        expect(screen.getByRole("button", { name: "Downloaded" })).toHaveAttribute("aria-pressed", "true");
        act(() => useOfflineStore.setState({ progress: { done: 1, total: 3 } as never }));
        expect(screen.getByRole("button", { name: "Downloading 1/3" })).toBeInTheDocument();
        act(() => useOfflineStore.setState({ downloaded: new Set(), progress: null }));
    });
});

describe("LikedSongsPage", () => {
    it("lists liked songs, newest first, with deleted ones apart", () => {
        renderApp(<LikedSongsPage />);
        expect(titles()).toEqual(["Alpha", "Beta", "Unavailable song", "Gone"]);
        expect(screen.queryByRole("button", { name: "More options for Liked Songs" })).not.toBeNull();
    });

    it("moves, unlikes and queues from the menus", async () => {
        const { controller } = renderApp(<LikedSongsPage />);
        fireEvent.contextMenu(screen.getByText("Beta"));
        await userEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
        await vi.waitFor(() => expect(titles().slice(0, 2)).toEqual(["Beta", "Alpha"]));
        fireEvent.contextMenu(screen.getByText("Unavailable song"));
        expect(screen.getByRole("menuitem", { name: "Move down" })).toBeDisabled();
        await userEvent.click(screen.getByRole("menuitem", { name: "Remove from Liked Songs" }));
        await vi.waitFor(() => expect(screen.queryByText("Unavailable song")).toBeNull());
        fireEvent.contextMenu(screen.getByText("Gone"));
        await userEvent.click(screen.getByRole("menuitem", { name: "Remove from Liked Songs" }));
        await vi.waitFor(() => expect(screen.queryByText("Gone")).toBeNull());
        await userEvent.click(screen.getByRole("button", { name: "More options for Liked Songs" }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
        expect(controller.queue.getPriorityEntries()).toHaveLength(2);
    });

    it("reorders by dragging", async () => {
        renderApp(<LikedSongsPage />);
        fireEvent.pointerDown(screen.getByText("Alpha").closest(".track-list__row")!, { button: 0, clientY: 10 });
        // Rows are 56px: past the middle of the second row.
        act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: 120 })));
        act(() => void window.dispatchEvent(new MouseEvent("pointerup")));
        await vi.waitFor(() => expect(titles().slice(0, 2)).toEqual(["Beta", "Alpha"]));
    });
});

describe("HistoryPage", () => {
    it("explains that the history needs a server", () => {
        renderApp(<HistoryPage />);
        expect(screen.getByText(/Recently played is kept by the server/)).toBeInTheDocument();
    });

    it("loads the server's history, showing repeats once", async () => {
        useHistoryStore.setState({ plays: [], status: "idle", error: null });
        sessionMock.state.client = {
            // Server mode loads the server's deleted songs list.
            deletedSongs: vi.fn(async () => [deleted]),
            history: vi.fn(async () => [
                { trackId: "a", playedAt: "3" },
                { trackId: "a", playedAt: "2" },
                { trackId: "b", playedAt: "1" },
                { trackId: "d", playedAt: "0" },
            ]),
        };
        // After the client: switching to the server reloads the deleted list.
        useLibraryStore.setState({ source: "server" });
        renderApp(<HistoryPage />);
        expect(screen.getByText("Loading…")).toBeInTheDocument();
        await vi.waitFor(() => expect(titles()).toEqual(["Alpha", "Beta", "Gone"]));
    });

    it("shows a failed load and an empty history", async () => {
        useLibraryStore.setState({ source: "server" });
        useHistoryStore.setState({ plays: [], status: "idle", error: null });
        sessionMock.state.client = { history: vi.fn(async () => Promise.reject(new Error("timeout"))) };
        const { rerender } = renderApp(<HistoryPage />);
        expect(await screen.findByText("Couldn't load the history: timeout")).toBeInTheDocument();
        act(() => useHistoryStore.setState({ status: "ready" }));
        rerender(<HistoryPage />);
        expect(screen.getByText("Songs you listen to, on any of your devices, appear here.")).toBeInTheDocument();
    });
});

describe("CollectionView", () => {
    it("puts extra content above the songs in one scroll area", () => {
        renderApp(
            <CollectionView kind="Artist" title="Band" byline="2 albums · " cover={<div />} rows={[{ key: "a", track: songs[0] }]} source={{ kind: "library", name: "x" }} emptyMessage="none" extraMenuItems={() => []} mainCount={1} listHeading="Songs">
                <p>Albums here</p>
            </CollectionView>
        );
        expect(screen.getByText("Albums here").closest(".collection-scroll")).not.toBeNull();
        expect(screen.getByRole("heading", { name: "Songs" })).toBeInTheDocument();
        expect(screen.getByText("2 albums · 1 song · 1 min")).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Band" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "More options for Band" })).toBeNull();
    });
});
