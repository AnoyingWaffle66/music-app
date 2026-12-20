import type { OnlineTrack, SpotifyTrack } from "@music/shared-types";
import { act, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogHost } from "../../components/dialogs/DialogHost";
import { useDownloadPause } from "../../online/download-pause";
import { listenForDownloads, useDownloadStore, type DownloadJob } from "../../online/download-store";
import { useImportStore, type ImportItem } from "../../spotify/import-store";
import { useLibraryStore } from "../../stores/library-store";
import { useToastStore } from "../../stores/ui-store";
import { answer } from "../../test/dialogs";
import { resetStore, track } from "../../test/fixtures";
import { renderApp } from "../../test/render";
import { emitEvent, invokeCalls, onInvoke } from "../../test/tauri";
import { DownloadsPage } from "./DownloadsPage";
import { MatchPicker } from "./MatchPicker";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const online = (id: string, fields: Partial<OnlineTrack> = {}) =>
    ({ recordingId: id, title: `Song ${id}`, artistCredit: "Artist", artists: [{ name: "Artist" }], isrc: null, lengthMs: 180_000, source: "deezer", release: { title: "LP" }, coverUrl: null, previewUrl: null, ...fields }) as OnlineTrack;
const job = (id: string, fields: Partial<DownloadJob>): DownloadJob => ({ track: online(id), jobId: "j", state: "queued", progress: null, error: null, candidates: [], ...fields });
const spotify = (id: string, fields: Partial<SpotifyTrack> = {}): SpotifyTrack => ({ spotifyId: id, title: `Spotify ${id}`, artists: ["Band", "Guest"], album: "Record", durationMs: 180_000, isrc: null, addedAt: null, ...fields });
const item = (id: string, fields: Partial<ImportItem>): ImportItem => ({ spotify: spotify(id), status: "pending", online: null, error: null, targets: [], ...fields });

let stop: () => void;
beforeEach(() => {
    resetStore(useLibraryStore);
    useLibraryStore.setState({ musicFolder: "/m" });
    useDownloadStore.setState({ jobs: {} });
    useImportStore.setState({ items: {}, source: "local" });
    useDownloadPause.setState({ local: false, server: null });
    onInvoke("start_download", "job");
    onInvoke("cancel_download", true);
    onInvoke("set_downloads_paused", undefined);
    stop = listenForDownloads();
});
afterEach(() => stop());

describe("DownloadsPage", () => {
    it("explains an empty page", () => {
        renderApp(<DownloadsPage />);
        expect(screen.getByText("Nothing downloading")).toBeInTheDocument();
        expect(screen.getByText("Downloads from online search and Spotify imports show up here.")).toBeInTheDocument();
        act(() => useDownloadPause.setState({ local: true }));
        expect(screen.getByText("Paused")).toBeInTheDocument();
    });

    it("groups downloads by what they need, with each one's state", () => {
        useDownloadStore.setState({
            jobs: {
                f: job("f", { state: "failed", error: "403" }),
                n: job("n", { state: "needsChoice" }),
                p: job("p", { state: "preparing" }),
                d: job("d", { state: "downloading", progress: 0.3 }),
                d2: job("d2", { state: "downloading" }),
                q: job("q", { state: "queued" }),
            },
        });
        useImportStore.setState({
            items: {
                u: item("u", { status: "unmatched", error: "No confident match online." }),
                c: item("c", { status: "cancelled", online: online("c") }),
                w: item("w", { status: "pending" }),
                w2: item("w2", { status: "pending", online: online("w2") }),
                m: item("m", { status: "matching" }),
            },
        });
        renderApp(<DownloadsPage />);
        expect(screen.getByText("3 in progress · 4 waiting · 4 need attention")).toBeInTheDocument();
        expect(screen.getByText("403")).toBeInTheDocument();
        expect(screen.getByText("No confident match on YouTube. Choose a source.")).toBeInTheDocument();
        expect(screen.getByText("Setting up…")).toBeInTheDocument();
        expect(screen.getByText("30%")).toBeInTheDocument();
        expect(screen.getByText("Downloading…")).toBeInTheDocument();
        expect(screen.getByText("Queued")).toBeInTheDocument();
        expect(screen.getByText(/No confident match online/)).toBeInTheDocument();
        expect(screen.getByText("Waiting to match")).toBeInTheDocument();
        expect(screen.getByText("Waiting to download")).toBeInTheDocument();
        expect(screen.getByText("Matching…")).toBeInTheDocument();
        expect(screen.getAllByText("Band, Guest").length).toBeGreaterThan(0);
        expect(screen.getByRole("button", { name: "Pick another…" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Find match…" })).toBeInTheDocument();
    });

    it("pauses and resumes, saying so on queued rows", async () => {
        useDownloadStore.setState({ jobs: { q: job("q", {}) } });
        useImportStore.setState({ items: { w: item("w", {}) } });
        // Resuming carries on matching the import; keep it matching.
        onInvoke("online_match", () => new Promise(() => {}));
        renderApp(<DownloadsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Pause" }));
        expect(await screen.findByText("Paused · 2 waiting")).toBeInTheDocument();
        expect(screen.getAllByText("Paused")).toHaveLength(2);
        await userEvent.click(screen.getByRole("button", { name: "Resume" }));
        expect(await screen.findByText("2 waiting")).toBeInTheDocument();
    });

    it("reports a pause it couldn't apply", async () => {
        onInvoke("set_downloads_paused", () => Promise.reject("backend gone"));
        useDownloadStore.setState({ jobs: { q: job("q", {}) } });
        renderApp(<DownloadsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Pause" }));
        await vi.waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toBe("Couldn't pause downloads: backend gone"));
    });

    it("retries failed downloads and cancelled imports", async () => {
        useDownloadStore.setState({ jobs: { f: job("f", { state: "failed", error: "x" }) } });
        useImportStore.setState({ items: { c: item("c", { status: "cancelled", online: online("c") }), u: item("u", { status: "unmatched" }) } });
        renderApp(<DownloadsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Retry failed" }));
        await vi.waitFor(() => expect(invokeCalls("start_download").length).toBeGreaterThan(0));
        expect(invokeCalls("start_download")[0]).toMatchObject({ track: { recordingId: "f" } });
        expect(useImportStore.getState().items.c.status).not.toBe("cancelled");
        expect(useImportStore.getState().items.u.status).toBe("unmatched");
    });

    it("retries, dismisses and picks a source for single downloads", async () => {
        const candidate = { url: "https://youtu.be/v", title: "Video", channel: "Ch", duration: 181, thumbnailUrl: null, score: 0.9 };
        useDownloadStore.setState({ jobs: { f: job("f", { state: "failed", error: "x" }), n: job("n", { state: "needsChoice", candidates: [candidate] }) } });
        renderApp(<DownloadsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(invokeCalls("start_download")[0]).toMatchObject({ track: { recordingId: "f" } });
        await userEvent.click(screen.getByRole("button", { name: "Choose…" }));
        await userEvent.click(screen.getByRole("button", { name: /Video/ }));
        expect(invokeCalls("start_download").at(-1)).toMatchObject({ track: { recordingId: "n" }, sourceUrl: "https://youtu.be/v" });
        act(() => useDownloadStore.setState({ jobs: { n: job("n", { state: "needsChoice" }) } }));
        await userEvent.click(screen.getByRole("button", { name: "Choose…" }));
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        expect(useDownloadStore.getState().jobs.n).toBeUndefined();
    });

    it("cancels a running download and skips import songs", async () => {
        useDownloadStore.setState({ jobs: { d: job("d", { state: "downloading" }) } });
        useImportStore.setState({ items: { w: item("w", {}), u: item("u", { status: "unmatched" }), c: item("c", { status: "cancelled" }) } });
        renderApp(<DownloadsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Cancel download of Song d" }));
        expect(invokeCalls("cancel_download")).toHaveLength(1);
        for (const button of screen.getAllByRole("button", { name: "Skip this song" })) await userEvent.click(button);
        expect(useImportStore.getState().items).toEqual({});
    });

    it("cancels everything after asking", async () => {
        useDownloadStore.setState({ jobs: { d: job("d", { state: "downloading" }), q: job("q", {}) } });
        useImportStore.setState({ items: { w: item("w", {}) } });
        renderApp(
            <>
                <DownloadsPage />
                <DialogHost />
            </>
        );
        await userEvent.click(screen.getByRole("button", { name: "Cancel all" }));
        await answer(false);
        expect(useImportStore.getState().items.w).toBeDefined();
        await userEvent.click(screen.getByRole("button", { name: "Cancel all" }));
        await answer(true);
        await vi.waitFor(() => expect(invokeCalls("cancel_download")).toHaveLength(2));
        expect(useImportStore.getState().items).toEqual({});
    });

    it("lists songs finished this session, and clears them", async () => {
        useImportStore.setState({ items: { x: item("x", { status: "done" }), y: item("y", { status: "done" }) } });
        renderApp(<DownloadsPage />);
        expect(screen.getByText("2 imported songs finished.")).toBeInTheDocument();
        useDownloadStore.setState({ jobs: { r: job("r", { state: "downloading" }) } });
        act(() => emitEvent("download:update", { recordingId: "r", jobId: "j", state: "done", track: track({ id: "t", title: "Fresh", artist: "Band" }) }));
        act(() => emitEvent("download:update", { recordingId: "r2", jobId: "j", state: "done", track: track({ id: "t2", title: "Fresh 2" }) }));
        expect(await screen.findByText("Fresh")).toBeInTheDocument();
        expect(screen.getByText("Band")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(screen.queryByText("Fresh")).toBeNull();
        expect(useImportStore.getState().items).toEqual({});
    });

    it("lists only the first 50 waiting import songs", () => {
        useImportStore.setState({ items: Object.fromEntries(Array.from({ length: 53 }, (_, i) => [`s${i}`, item(`s${i}`, {})])) });
        renderApp(<DownloadsPage />);
        expect(screen.getByText("and 3 more…")).toBeInTheDocument();
    });

    it("finds a match for an unmatched import song", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        onInvoke("online_search", [online("pick", { disambiguation: "remaster", lengthMs: 185_000 })]);
        useImportStore.setState({ items: { u: item("u", { status: "unmatched" }) } });
        renderApp(<DownloadsPage />);
        await userEvent.click(screen.getByRole("button", { name: "Find match…" }));
        await act(() => vi.advanceTimersByTimeAsync(400));
        await userEvent.click(await screen.findByRole("button", { name: /Song pick \(remaster\)/ }));
        expect(useImportStore.getState().items.u.online?.recordingId).toBe("pick");
        expect(screen.queryByRole("dialog")).toBeNull();
        vi.useRealTimers();
    });
});

describe("MatchPicker", () => {
    async function open(results: OnlineTrack[] | (() => Promise<never>), spotifyFields: Partial<SpotifyTrack> = {}) {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        onInvoke("online_search", results);
        const onClose = vi.fn();
        renderApp(<MatchPicker item={item("s", { spotify: spotify("s", { title: "Hit - 2011 Remaster", ...spotifyFields }) })} onPick={() => {}} onClose={onClose} />);
        await act(() => vi.advanceTimersByTimeAsync(400));
        return onClose;
    }
    afterEach(() => vi.useRealTimers());

    it("starts from the artist and core title, showing length differences", async () => {
        await open([online("a", { lengthMs: 180_000 }), online("b", { lengthMs: 188_000 }), online("c", { lengthMs: 100_000 }), online("d", { lengthMs: 179_000 }), online("e", { lengthMs: null })]);
        expect(screen.getByLabelText("Search songs")).toHaveValue("Band Hit");
        expect(screen.getByText(/Band, Guest · Record · 3:00/)).toBeInTheDocument();
        expect(await screen.findByText("exact")).toHaveClass("source-picker__diff--good");
        expect(screen.getByText("+8s")).toHaveClass("source-picker__diff--warn");
        expect(screen.getByText("−80s")).toHaveClass("source-picker__diff--bad");
        expect(screen.getByText("−1s")).toHaveClass("source-picker__diff--good");
    });

    it("says when nothing matched, or the search failed, and closes", async () => {
        const onClose = await open([], { album: null, durationMs: 0, artists: [] });
        expect(await screen.findByText("No matches. Try fewer words.")).toBeInTheDocument();
        expect(screen.getByLabelText("Search songs")).toHaveValue("Hit");
        onInvoke("online_search", () => Promise.reject({ kind: "network", message: "offline" }));
        fireEvent.change(screen.getByLabelText("Search songs"), { target: { value: "other" } });
        await act(() => vi.advanceTimersByTimeAsync(400));
        expect(await screen.findByText("offline")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(onClose).toHaveBeenCalled();
    });
});
