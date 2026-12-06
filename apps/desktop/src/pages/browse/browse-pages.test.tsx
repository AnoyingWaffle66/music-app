import { artistKey, groupAlbums } from "@music/library";
import { act, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogHost } from "../../components/dialogs/DialogHost";
import { loadCollections, useCollectionsStore } from "../../stores/collections-store";
import { useLibraryStore } from "../../stores/library-store";
import { useNavigationStore } from "../../stores/ui-store";
import { answer } from "../../test/dialogs";
import { playlist, resetStore, track } from "../../test/fixtures";
import { mockLayout } from "../../test/layout";
import { memoryUserLibraryStore } from "../../test/memory-store";
import { renderApp } from "../../test/render";
import { onInvoke } from "../../test/tauri";
import { PlaylistsPage } from "../playlists/PlaylistsPage";
import { AlbumPage, AlbumsPage, ArtistPage, ArtistsPage } from "./BrowsePages";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const songs = [
    track({ id: "1", title: "One", album: "First", artist: "Band", albumArtist: "Band", year: 2001, trackNumber: 1 }),
    track({ id: "2", title: "Two", album: "First", artist: "Band", albumArtist: "Band", year: 2001, trackNumber: 2 }),
    // Songs by different artists: the album is by "Various artists".
    track({ id: "3", title: "Side A", album: "Split", artist: "Friend" }),
    track({ id: "5", title: "Side B", album: "Split", artist: "Other" }),
    track({ id: "4", title: "Loose", artist: "Solo" }),
];
const page = () => useNavigationStore.getState().page;

let restore: () => void;
beforeEach(async () => {
    restore = mockLayout(800, 2000);
    resetStore(useLibraryStore);
    resetStore(useNavigationStore);
    useLibraryStore.setState({ musicFolder: "/m", status: "ready" });
    useLibraryStore.getState().addTracks(songs);
    onInvoke("get_track_artwork", null);
    await loadCollections(memoryUserLibraryStore({ playlists: [playlist("p", ["1"], { name: "Mix" }), playlist("e", [], { name: "Empty" })], likedTracks: [{ trackId: "2", likedAt: "x" }] }).store);
});
afterEach(() => restore());

describe("PlaylistsPage", () => {
    it("shows Liked Songs and each playlist as cards", async () => {
        const { controller } = renderApp(<PlaylistsPage />);
        expect(screen.getByText("2 playlists")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Play Empty" })).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Play Mix" }));
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("1"));
        await userEvent.click(screen.getByRole("button", { name: "Play Liked Songs" }));
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("2"));
        await userEvent.click(screen.getByRole("button", { name: "Open Mix" }));
        expect(page()).toEqual({ name: "playlist", playlistId: "p" });
    });

    it("has card and page menus, and creates playlists", async () => {
        renderApp(
            <>
                <PlaylistsPage />
                <DialogHost />
            </>
        );
        const more = screen.getByRole("button", { name: "More options for Mix" });
        await userEvent.click(more);
        expect(screen.getByRole("menuitem", { name: "Play" })).toBeInTheDocument();
        expect(more).toHaveAttribute("aria-expanded", "true");
        fireEvent.keyDown(document, { key: "Escape" });
        await userEvent.click(screen.getByRole("button", { name: "More options for Liked Songs" }));
        fireEvent.keyDown(document, { key: "Escape" });
        fireEvent.contextMenu(screen.getByText("Playlists", { selector: "h1" }));
        expect(screen.getByRole("menuitem", { name: "New playlist" })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        await userEvent.click(screen.getByRole("button", { name: "New playlist" }));
        await answer("Third");
        await screen.findByText("Third");
    });

    it("warns when playlists couldn't be loaded", () => {
        useCollectionsStore.setState({ status: "error", error: "Bad JSON." });
        renderApp(<PlaylistsPage />);
        expect(screen.getByText(/Couldn't load your playlists.*Bad JSON\./)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "New playlist" })).toBeDisabled();
    });
});

describe("AlbumsPage and ArtistsPage", () => {
    it("lists albums, filters them, and plays or opens one", async () => {
        const { controller } = renderApp(<AlbumsPage />);
        expect(screen.getByText("First")).toBeInTheDocument();
        expect(screen.getByText("2001 · Band")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Play First" }));
        await vi.waitFor(() => expect(controller.queue.getTracks().map(t => t.id)).toEqual(["1", "2"]));
        fireEvent.contextMenu(screen.getByText("First"));
        await userEvent.click(screen.getByRole("menuitem", { name: "Go to artist" }));
        expect(page()).toEqual({ name: "artist", artistKey: artistKey("Band") });
        fireEvent.contextMenu(screen.getByText("Split"));
        expect(screen.queryByRole("menuitem", { name: "Go to artist" })).toBeNull();
        fireEvent.keyDown(document, { key: "Escape" });
        await userEvent.type(screen.getByLabelText("Filter albums"), "zzz");
        expect(await screen.findByText("No albums match.")).toBeInTheDocument();
    });

    it("lists artists with their counts", async () => {
        const { controller } = renderApp(<ArtistsPage />);
        expect(screen.getByText("Band")).toBeInTheDocument();
        expect(screen.getByText("1 album · 2 songs")).toBeInTheDocument();
        expect(screen.getAllByText("1 album · 1 song")).toHaveLength(2);
        expect(screen.getByText("1 song")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Play Solo" }));
        await vi.waitFor(() => expect(controller.queue.getCurrentTrack()?.id).toBe("4"));
        fireEvent.contextMenu(screen.getByText("Solo"));
        expect(screen.getByRole("menuitem", { name: "Play" })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        await userEvent.type(screen.getByLabelText("Filter artists"), "sol");
        await vi.waitFor(() => expect(screen.queryByText("Band")).toBeNull());
    });

    it("explains an empty or loading library", () => {
        useLibraryStore.setState({ tracks: [], byId: new Map(), status: "scanning" });
        const { rerender } = renderApp(<AlbumsPage />);
        expect(screen.getByText("Loading the library…")).toBeInTheDocument();
        act(() => useLibraryStore.setState({ status: "ready" }));
        rerender(<ArtistsPage />);
        expect(screen.getByText("No songs yet, so no artists.")).toBeInTheDocument();
    });
});

describe("AlbumPage and ArtistPage", () => {
    const albumKey = (name: string) => groupAlbums(songs).find(a => a.name === name)!.key;

    it("shows an album, linking to its artist", async () => {
        const { controller } = renderApp(<AlbumPage albumKey={albumKey("First")} />);
        expect(screen.getByText(/· 2001 ·/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "More options for First" }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
        expect(controller.queue.getPriorityEntries()).toHaveLength(2);
        await userEvent.click(screen.getByRole("button", { name: "Band" }));
        expect(page()).toEqual({ name: "artist", artistKey: artistKey("Band") });
    });

    it("doesn't link an album by several artists, and says when one is gone", () => {
        const { rerender } = renderApp(<AlbumPage albumKey={albumKey("Split")} />);
        expect(screen.queryByRole("button", { name: "Various artists" })).toBeNull();
        expect(screen.getByText(/Various artists/)).toBeInTheDocument();
        rerender(<AlbumPage albumKey="nope" />);
        expect(screen.getByText("No songs from this album are in the library.")).toBeInTheDocument();
    });

    it("shows an artist's albums above their songs", async () => {
        const { controller, rerender } = renderApp(<ArtistPage artistKey={artistKey("Band")} />);
        expect(screen.getByRole("region", { name: "Albums" })).toHaveTextContent("First");
        expect(screen.getByRole("heading", { name: "Songs" })).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "More options for Band" }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
        expect(controller.queue.getPriorityEntries().length).toBeGreaterThan(0);
        rerender(<ArtistPage artistKey={artistKey("Solo")} />);
        expect(screen.queryByRole("region", { name: "Albums" })).toBeNull();
        rerender(<ArtistPage artistKey="nobody" />);
        expect(screen.getByText("No songs by this artist are in the library.")).toBeInTheDocument();
    });
});
