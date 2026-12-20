// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("expo-router", () => ({
    useFocusEffect: (effect: () => void) => jest.requireActual("react").useEffect(effect, [effect]),
}));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
const mockPause = mockStore({ paused: false });
jest.mock("../online/download-pause", () => ({
    useDownloadsPaused: () => mockPause((state: { paused: boolean }) => state.paused),
    setDownloadsPaused: jest.fn(async () => {}),
}));
jest.mock("../online/download-store", () => ({
    ...jest.requireActual("../online/download-store"),
    startDownload: jest.fn(async () => {}),
    cancelDownload: jest.fn(),
    cancelRedownload: jest.fn(),
    clearFailed: jest.fn(),
}));
jest.mock("../server/session", () => ({ useSession: mockStore({ status: { kind: "offline" } }) }));
jest.mock("../spotify/import-store", () => ({
    useImports: mockStore({ items: {}, fetching: null }),
    loadImports: jest.fn(async () => {}),
    retryItem: jest.fn(async () => {}),
    skipItem: jest.fn(async () => {}),
}));
const mockSheet = { item: undefined as unknown, onClose: null as null | (() => void) };
jest.mock("../online/MatchSheet", () => ({
    MatchSheet: ({ item, onClose }: { item: unknown; onClose: () => void }) => {
        mockSheet.item = item;
        mockSheet.onClose = onClose;
        return null;
    },
}));
jest.mock("../ui/prompt-store", () => ({ promptText: jest.fn() }));
jest.mock("../ui/toast-store", () => ({ notify: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import type { OnlineTrack, VideoCandidate } from "@music/shared-types";
import DownloadsScreen from "../app/downloads";
import { setDownloadsPaused } from "../online/download-pause";
import {
    cancelDownload,
    cancelRedownload,
    clearFailed,
    startDownload,
    useDownloads,
    type DownloadJob,
    type RedownloadJob,
} from "../online/download-store";
import { useSession } from "../server/session";
import { loadImports, retryItem, skipItem, useImports } from "../spotify/import-store";
import { promptText } from "../ui/prompt-store";
import { notify } from "../ui/toast-store";
import { byProps } from "../../test/queries";

type Settable = { setState: (state: object) => void };
const press = (text: string) => fireEvent.press(screen.getByText(text));

const track = (id: string, change: Partial<OnlineTrack> = {}): OnlineTrack =>
    ({ recordingId: id, title: `Song ${id}`, artistCredit: "Band", lengthMs: 200_000, coverUrl: null, ...change }) as OnlineTrack;
const job = (id: string, state: DownloadJob["state"], change: Partial<DownloadJob> = {}): DownloadJob =>
    ({ track: track(id), state, progress: null, error: null, candidates: [], ...change }) as DownloadJob;
const candidate = (url: string, change: Partial<VideoCandidate> = {}): VideoCandidate =>
    ({ url, title: `Video ${url}`, channel: "Channel", duration: 201, thumbnailUrl: null, score: 0.5, ...change }) as VideoCandidate;
const importItem = (id: string, status: string, change: object = {}) => ({
    spotify: { spotifyId: id, title: `Spotify ${id}`, artists: ["Band", "Friend"], album: null, durationMs: 1, isrc: null, addedAt: null },
    status,
    online: null,
    error: null,
    ...change,
});

function setJobs(...jobs: DownloadJob[]) {
    useDownloads.setState({ jobs: Object.fromEntries(jobs.map(entry => [entry.track.recordingId, entry])) });
}
function setRedownloads(...jobs: RedownloadJob[]) {
    useDownloads.setState({ redownloads: Object.fromEntries(jobs.map(entry => [entry.trackId, entry])) });
}
function setImports(...items: ReturnType<typeof importItem>[]) {
    (useImports as unknown as Settable).setState({ items: Object.fromEntries(items.map(entry => [entry.spotify.spotifyId, entry])) });
}
const setPaused = (paused: boolean) => (mockPause as unknown as Settable).setState({ paused });
/** The addresses of the images shown (expo-image hands its view a list of sources). */
const images = () =>
    screen.container
        .queryAll(node => node.type === "ViewManagerAdapter_ExpoImage")
        .flatMap(node => [node.props.source].flat().map((source: { uri: string }) => source.uri));
/** The widths of the progress bars' fills, in order. */
const fills = () =>
    screen.container
        .queryAll(node => node.type === "View")
        .map(node => [node.props.style].flat(2).find((style: { width?: unknown }) => style?.width !== undefined)?.width)
        .filter(width => width !== undefined && width !== 46 && width !== 96);

beforeEach(() => {
    jest.clearAllMocks();
    useDownloads.setState({ jobs: {}, redownloads: {} });
    setImports();
    setPaused(false);
    (useSession as unknown as Settable).setState({ status: { kind: "offline" } });
    mockSheet.item = undefined;
});

describe("with nothing to show", () => {
    it("says how to add songs, and loads the import", async () => {
        await render(<DownloadsScreen />);
        expect(screen.getByText(/Nothing downloading/)).toBeOnTheScreen();
        expect(screen.queryByText("Pause")).toBeNull();
        expect(loadImports).toHaveBeenCalledTimes(1);
    });

    it("loads the import again once connected", async () => {
        await render(<DownloadsScreen />);
        await act(async () => (useSession as unknown as Settable).setState({ status: { kind: "online" } }));
        expect(loadImports).toHaveBeenCalledTimes(2);
    });

    it("shows that downloads are paused, and resumes them", async () => {
        setPaused(true);
        await render(<DownloadsScreen />);
        expect(screen.getByText("Paused")).toBeOnTheScreen();
        expect(screen.getByText(/Nothing downloading/)).toBeOnTheScreen();
        await press("Resume");
        expect(setDownloadsPaused).toHaveBeenCalledWith(false);
    });
});

describe("downloads in progress", () => {
    it("counts what's downloading and waiting, and pauses", async () => {
        setJobs(job("a", "downloading", { progress: 0.42 }), job("b", "queued"), job("c", "tagging"));
        await render(<DownloadsScreen />);
        expect(screen.getByText("2 downloading · 1 waiting")).toBeOnTheScreen();
        expect(screen.getByText("In progress · 3")).toBeOnTheScreen();
        expect(screen.getByText("Downloading · 42%")).toBeOnTheScreen();
        expect(screen.getByText("Queued")).toBeOnTheScreen();
        expect(screen.getByText("Saving to the library")).toBeOnTheScreen();
        expect(fills()).toEqual(["42%", "100%", "100%"]);
        await press("Pause");
        expect(setDownloadsPaused).toHaveBeenCalledWith(true);
    });

    it.each([
        ["preparing", "Preparing"],
        ["matching", "Finding the audio on YouTube"],
    ] as const)("labels a %s download", async (state, label) => {
        setJobs(job("a", state));
        await render(<DownloadsScreen />);
        expect(screen.getByText(label)).toBeOnTheScreen();
        expect(screen.getByText("1 downloading")).toBeOnTheScreen();
    });

    it("caps the bar at full, and shows a download with no known amount", async () => {
        setJobs(job("a", "downloading", { progress: 1.3 }), job("b", "downloading"));
        await render(<DownloadsScreen />);
        expect(fills()).toEqual(["100%", "100%"]);
        expect(screen.getByText("Downloading")).toBeOnTheScreen();
    });

    it("marks queued songs as paused while paused", async () => {
        setPaused(true);
        setJobs(job("a", "queued"), job("b", "queued"));
        await render(<DownloadsScreen />);
        expect(screen.getByText("Paused · 2 waiting")).toBeOnTheScreen();
        expect(screen.getAllByText("Paused")).toHaveLength(2);
    });

    it("shows the cover when there is one, and cancels", async () => {
        setJobs(job("a", "downloading", { track: track("a", { coverUrl: "https://cover" }) }));
        await render(<DownloadsScreen />);
        expect(images()).toEqual(["https://cover"]);
        expect(screen.queryByText("icon:music-note")).toBeNull();
        await press("icon:close");
        expect(cancelDownload).toHaveBeenCalledWith("a");
    });

    it("counts Spotify songs still being matched as waiting", async () => {
        setJobs(job("a", "downloading"));
        setImports(
            importItem("s1", "pending"),
            importItem("s2", "matching"),
            importItem("s3", "downloading", { online: { recordingId: "a" } }), // shown as job "a"
            importItem("s4", "downloading", { online: { recordingId: "gone" } }),
            importItem("s5", "done"),
        );
        await render(<DownloadsScreen />);
        expect(screen.getByText("1 downloading · 3 waiting")).toBeOnTheScreen();
        expect(screen.getByText("3 songs from the Spotify import waiting")).toBeOnTheScreen();
    });

    it("says when only one Spotify song waits, paused", async () => {
        setPaused(true);
        setImports(importItem("s1", "pending"));
        await render(<DownloadsScreen />);
        expect(screen.getByText("1 song from the Spotify import waiting (paused)")).toBeOnTheScreen();
        expect(screen.getByText("Paused · 1 waiting")).toBeOnTheScreen();
        expect(screen.queryByText(/In progress/)).toBeNull();
    });

    it("says just downloading when only Spotify songs wait", async () => {
        setImports(importItem("s1", "downloading"));
        await render(<DownloadsScreen />);
        expect(screen.getByText("1 waiting")).toBeOnTheScreen();
    });
});

describe("needing attention", () => {
    it("shows failed downloads with their error, and retries or clears them", async () => {
        setJobs(job("a", "failed", { error: "Network down" }), job("b", "failed"), job("c", "downloading"));
        await render(<DownloadsScreen />);
        expect(screen.getByText("Needs attention · 2")).toBeOnTheScreen();
        expect(screen.getByText("Network down")).toBeOnTheScreen();
        expect(screen.getByText("Failed")).toBeOnTheScreen();
        expect(fills()).toEqual(["100%"]); // only the running one has a bar

        await fireEvent.press(screen.getAllByText("icon:refresh")[1]);
        expect(startDownload).toHaveBeenCalledWith(track("b"));
        jest.mocked(startDownload).mockClear();
        await press("Retry failed");
        expect(startDownload).toHaveBeenCalledTimes(2);
        expect(startDownload).toHaveBeenCalledWith(track("a"));
        await press("Clear");
        expect(clearFailed).toHaveBeenCalled();
    });

    it("offers no retry-all when no download failed", async () => {
        setJobs(job("a", "needsChoice"));
        await render(<DownloadsScreen />);
        expect(screen.getByText("No confident match on YouTube. Choose a source.")).toBeOnTheScreen();
        expect(screen.queryByText("Retry failed")).toBeNull();
        expect(screen.getByText("Clear")).toBeOnTheScreen();
    });

    it("lists Spotify songs with no match, and finds a match, retries or skips", async () => {
        const unmatched = importItem("s1", "unmatched");
        const cancelled = importItem("s2", "cancelled", { online: { recordingId: "x" }, error: "Dismissed" });
        const cancelledNoMatch = importItem("s3", "cancelled");
        setImports(unmatched, cancelled, cancelledNoMatch);
        await render(<DownloadsScreen />);
        expect(screen.getByText("Needs attention · 3")).toBeOnTheScreen();
        expect(screen.queryByText("Clear")).toBeNull();
        expect(screen.getByText("Spotify s1")).toBeOnTheScreen();
        expect(screen.getAllByText("Band, Friend")).toHaveLength(3);
        expect(screen.getAllByText("No confident match online.")).toHaveLength(2);
        expect(screen.getByText("Dismissed")).toBeOnTheScreen();
        expect(screen.getAllByText("Pick another…")).toHaveLength(2);

        await fireEvent.press(screen.getByLabelText("Retry"));
        expect(retryItem).toHaveBeenCalledWith("s2");
        await fireEvent.press(screen.getAllByLabelText("Skip this song")[0]);
        expect(skipItem).toHaveBeenCalledWith("s1");

        await press("Find match…");
        expect(mockSheet.item).toEqual(unmatched);
        await act(async () => mockSheet.onClose!());
        expect(mockSheet.item).toBeNull();
    });

    it("shows at most 50 unmatched songs", async () => {
        setImports(...Array.from({ length: 53 }, (_, index) => importItem(`s${index}`, "unmatched")));
        await render(<DownloadsScreen />);
        expect(screen.getAllByText("Find match…")).toHaveLength(50);
        expect(screen.getByText("and 3 more in Import from Spotify…")).toBeOnTheScreen();
    });
});

describe("choosing a source", () => {
    const choosing = (change: Partial<DownloadJob> = {}) =>
        job("a", "needsChoice", {
            candidates: [candidate("https://youtu.be/1", { thumbnailUrl: "https://thumb" }), candidate("https://youtu.be/2", { channel: "", duration: null })],
            ...change,
        });

    it("lists the videos found, and downloads the one picked", async () => {
        setJobs(choosing());
        await render(<DownloadsScreen />);
        expect(screen.queryByText(/Choose a source for/)).toBeNull();
        await press("Choose…");
        expect(screen.getByText("Choose a source for “Song a”")).toBeOnTheScreen();
        expect(screen.getByText("Band · 3:20")).toBeOnTheScreen();
        expect(screen.getByText("Channel · 3:21")).toBeOnTheScreen();
        expect(images()).toEqual(["https://thumb"]);
        await press("Video https://youtu.be/2");
        expect(startDownload).toHaveBeenCalledWith(track("a"), "https://youtu.be/2");
        expect(screen.queryByText(/Choose a source for/)).toBeNull();
    });

    it("says when YouTube found nothing, and leaves out an unknown length", async () => {
        setJobs(choosing({ candidates: [], track: track("a", { lengthMs: null }) }));
        await render(<DownloadsScreen />);
        await press("Choose…");
        expect(screen.getByText("YouTube returned no videos for this song.")).toBeOnTheScreen();
        expect(screen.getAllByText("Band").length).toBeGreaterThan(1);
    });

    it("downloads from a pasted YouTube link, and turns down anything else", async () => {
        setJobs(choosing());
        await render(<DownloadsScreen />);
        await press("Choose…");
        await press("Paste a YouTube link…");
        expect(screen.queryByText(/Choose a source for/)).toBeNull();
        const [title, placeholder, initial, submit, options] = jest.mocked(promptText).mock.calls[0];
        expect([title, placeholder, initial, options]).toEqual([
            "Download from a YouTube link",
            "https://www.youtube.com/watch?v=…",
            "",
            { confirm: "Download", keyboard: "url" },
        ]);
        submit("https://example.com/song");
        expect(notify).toHaveBeenCalledWith("That isn't a YouTube link.");
        expect(startDownload).not.toHaveBeenCalled();
        submit("https://www.youtube.com/watch?v=abc");
        expect(startDownload).toHaveBeenCalledWith(track("a"), "https://www.youtube.com/watch?v=abc");
    });

    it("closes from the backdrop", async () => {
        setJobs(choosing());
        await render(<DownloadsScreen />);
        await press("Choose…");
        await fireEvent.press(byProps({ style: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" } }));
        expect(screen.queryByText(/Choose a source for/)).toBeNull();
    });

    it("closes by itself once the download moves on", async () => {
        setJobs(choosing());
        await render(<DownloadsScreen />);
        await press("Choose…");
        await act(async () => setJobs(job("a", "downloading")));
        expect(screen.queryByText(/Choose a source for/)).toBeNull();
    });
});

describe("replacing audio", () => {
    it("lists songs being replaced with their phase, and cancels", async () => {
        setRedownloads(
            { trackId: "t1", title: "Old one", phase: "preparing", progress: null },
            { trackId: "t2", title: "Old two", phase: "downloading", progress: 0.5 },
            { trackId: "t3", title: "Old three", phase: "replacing", progress: null },
            { trackId: "t4", title: "Old four", phase: "downloading", progress: null },
        );
        await render(<DownloadsScreen />);
        expect(screen.getByText("Replacing audio")).toBeOnTheScreen();
        expect(screen.getByText("Preparing")).toBeOnTheScreen();
        expect(screen.getByText("Downloading · 50%")).toBeOnTheScreen();
        expect(screen.getByText("Replacing the file")).toBeOnTheScreen();
        expect(screen.getByText("Downloading")).toBeOnTheScreen();
        expect(fills()).toEqual(["100%", "50%", "100%", "100%"]);
        expect(screen.queryByText("Pause")).toBeNull();
        await fireEvent.press(screen.getAllByText("icon:close")[2]);
        expect(cancelRedownload).toHaveBeenCalledWith("t3");
    });
});
