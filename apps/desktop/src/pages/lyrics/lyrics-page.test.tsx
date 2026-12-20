import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLibraryStore } from "../../stores/library-store";
import { resetStore, track } from "../../test/fixtures";
import { renderApp } from "../../test/render";
import { sessionMock } from "../../test/session-mock";
import { invokeCalls, onInvoke } from "../../test/tauri";
import { LyricsPage } from "./LyricsPage";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const song = track({ id: "a", title: "Alpha", artist: "Band", uri: "/music/Band/Alpha.m4a" });
const library = { kind: "library", name: "All Songs" } as const;
const synced = "[00:01.00]First line\n[00:05.00]Second line\n[00:09.00]Third line";

beforeEach(() => {
    sessionMock.reset();
    resetStore(useLibraryStore);
    useLibraryStore.getState().addTracks([song]);
    onInvoke("get_track_artwork", null);
});
afterEach(() => vi.restoreAllMocks());

async function renderPlaying() {
    const app = renderApp(<LyricsPage />);
    await act(() => app.controller.playSource(library, [song], 0));
    return app;
}

const line = (text: string) => screen.getByRole("button", { name: text });

describe("LyricsPage", () => {
    it("asks for a song when nothing is playing", () => {
        renderApp(<LyricsPage />);
        expect(screen.getByText("Play a song to see its lyrics.")).toBeInTheDocument();
    });

    it("highlights the line being sung and jumps to a clicked line", async () => {
        onInvoke("track_lyrics", { status: "found", lrc: synced });
        const { controller } = await renderPlaying();

        expect(await screen.findByText("First line")).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Alpha" })).toBeInTheDocument();
        expect(invokeCalls("track_lyrics")).toEqual([{ track: song, refresh: false }]);

        act(() => controller.previewPosition(5.5));
        expect(line("Second line")).toHaveAttribute("aria-current", "true");
        expect(line("First line")).toHaveClass("lyrics__line--past");
        expect(line("Third line")).not.toHaveClass("lyrics__line--active");

        await userEvent.click(line("Third line"));
        expect(invokeCalls("seek_file")).toEqual([{ location: 9 }]);
        await vi.waitFor(() => expect(line("Third line")).toHaveAttribute("aria-current", "true"));
    });

    it("shows unsynced lyrics as text", async () => {
        onInvoke("track_lyrics", { status: "found", lrc: "Just words\nMore words" });
        await renderPlaying();

        expect(await screen.findByText("These lyrics aren't synced to the song.")).toBeInTheDocument();
        expect(screen.getByText("More words")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Just words" })).toBeNull();
    });

    it("says when there are none, and can search again", async () => {
        onInvoke("track_lyrics", (args: { refresh: boolean }) =>
            args.refresh ? { status: "found", lrc: synced } : { status: "none" }
        );
        await renderPlaying();

        expect(await screen.findByText("No lyrics found for this song.")).toBeInTheDocument();
        expect(screen.getByText('To use your own, put "Alpha.lrc" next to the song\'s file.')).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Search again" }));
        expect(await screen.findByText("Second line")).toBeInTheDocument();
        expect(invokeCalls("track_lyrics").at(-1)).toEqual({ track: song, refresh: true });
    });

    it("says when a song is instrumental", async () => {
        onInvoke("track_lyrics", { status: "instrumental" });
        await renderPlaying();
        expect(await screen.findByText(/Instrumental/)).toBeInTheDocument();
    });

    it("explains failures and tries again", async () => {
        let fail = true;
        onInvoke("track_lyrics", () =>
            fail ? Promise.reject({ kind: "network", message: "Couldn't reach LRCLIB." }) : { status: "found", lrc: synced }
        );
        await renderPlaying();

        expect(await screen.findByText("Couldn't reach LRCLIB.")).toBeInTheDocument();
        fail = false;
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("First line")).toBeInTheDocument();
    });
});
