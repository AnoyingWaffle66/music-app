import type { OnlineTrack } from "@music/shared-types";

type Status = { playing?: boolean; didJustFinish?: boolean; error?: string };
class MockAudio {
    static all: MockAudio[] = [];
    listener: ((status: Status) => void) | null = null;
    calls: string[] = [];
    constructor(readonly url: string) {
        MockAudio.all.push(this);
    }
    addListener(_event: string, listener: (status: Status) => void) {
        this.listener = listener;
    }
    send(status: Status) {
        this.listener!(status);
    }
    play() {
        this.calls.push("play");
    }
    pause() {
        this.calls.push("pause");
    }
    remove() {
        this.calls.push("remove");
    }
    release() {
        this.calls.push("release");
    }
}
jest.mock("expo-audio", () => ({ createAudioPlayer: (url: string) => new MockAudio(url) }));
const mockPlayer = {
    playing: false,
    listeners: [] as (() => void)[],
    pause: jest.fn(),
    getSnapshot: () => ({ playing: mockPlayer.playing }),
    subscribe: (listener: () => void) => mockPlayer.listeners.push(listener),
};
jest.mock("../playback/controller", () => ({ player: mockPlayer }));
const mockPreviewUrl = jest.fn(async (_id: string): Promise<string | null> => null);
jest.mock("./local-online", () => ({ onlinePreviewUrl: (id: string) => mockPreviewUrl(id) }));
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));

// Required after `mockPlayer` exists: the module subscribes to the player when loaded.
const { stopPreview, togglePreview, usePreview }: typeof import("./preview") = require("./preview");

const result = (id: string, previewUrl: string | null = `http://deezer/${id}`) => ({ recordingId: id, previewUrl }) as OnlineTrack;
const preview = () => usePreview.getState();
const last = () => MockAudio.all.at(-1)!;
const FAILED = "Couldn't play the preview. Previews stream from the internet, not from your server.";

beforeEach(() => {
    stopPreview();
    MockAudio.all = [];
    mockPlayer.playing = false;
    mockPlayer.pause.mockClear();
    mockPreviewUrl.mockReset().mockResolvedValue(null);
    mockNotify.mockClear();
});
afterEach(() => jest.useRealTimers());

it("plays a fresh preview link, falling back to the result's own", async () => {
    mockPreviewUrl.mockResolvedValueOnce("http://fresh/a");
    const starting = togglePreview(result("a"));
    expect(preview()).toEqual({ recordingId: "a", loading: true });
    await starting;
    expect(last().url).toBe("http://fresh/a");
    expect(last().calls).toEqual(["play"]);

    await togglePreview(result("b"));
    expect(last().url).toBe("http://deezer/b");

    mockPreviewUrl.mockRejectedValueOnce(new Error("offline"));
    await togglePreview(result("c"));
    expect(last().url).toBe("http://deezer/c");
});

it("shows loading until it plays, and stops at the end, freeing the player", async () => {
    await togglePreview(result("a"));
    last().send({ playing: false });
    expect(preview().loading).toBe(true);
    last().send({ playing: true });
    expect(preview()).toEqual({ recordingId: "a", loading: false });
    last().send({ playing: true });
    last().send({ didJustFinish: true });
    expect(preview()).toEqual({ recordingId: null, loading: false });
    expect(last().calls).toEqual(["play", "pause", "remove", "release"]);
});

it("stops when the same result is tapped again", async () => {
    await togglePreview(result("a"));
    await togglePreview(result("a"));
    expect(preview().recordingId).toBeNull();
    expect(MockAudio.all).toHaveLength(1);
});

it("switches to another result, ignoring the old player's updates", async () => {
    await togglePreview(result("a"));
    const old = last();
    await togglePreview(result("b"));
    expect(old.calls).toContain("release");
    old.send({ error: "late" });
    expect(mockNotify).not.toHaveBeenCalled();
    expect(preview().recordingId).toBe("b");
});

it("pauses the library player, and stops when it plays again", async () => {
    mockPlayer.playing = true;
    await togglePreview(result("a"));
    expect(mockPlayer.pause).toHaveBeenCalled();

    mockPlayer.playing = false;
    mockPlayer.listeners.forEach(listener => listener());
    expect(preview().recordingId).toBe("a");
    mockPlayer.playing = true;
    mockPlayer.listeners.forEach(listener => listener());
    expect(preview().recordingId).toBeNull();
});

it("says when there's no preview", async () => {
    await togglePreview(result("a", null));
    expect(preview()).toEqual({ recordingId: null, loading: false });
    expect(mockNotify).toHaveBeenCalledWith("No preview for this song.");
    expect(MockAudio.all).toHaveLength(0);
});

it("drops a link that came after a newer tap", async () => {
    let resolve!: (url: string | null) => void;
    mockPreviewUrl.mockReturnValueOnce(new Promise(r => (resolve = r)));
    const first = togglePreview(result("a"));
    stopPreview();
    resolve("http://late");
    await first;
    expect(MockAudio.all).toHaveLength(0);
});

it("says when the preview fails to play", async () => {
    await togglePreview(result("a"));
    last().send({ error: "404" });
    expect(mockNotify).toHaveBeenCalledWith(FAILED);
    expect(preview().recordingId).toBeNull();
});

it("gives up on a preview that hasn't started in 10 s", async () => {
    jest.useFakeTimers();
    await togglePreview(result("a"));
    jest.advanceTimersByTime(9_999);
    expect(mockNotify).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(mockNotify).toHaveBeenCalledWith(FAILED);
    expect(preview().recordingId).toBeNull();
});

it("doesn't time out once playing", async () => {
    jest.useFakeTimers();
    await togglePreview(result("a"));
    last().send({ playing: true });
    jest.advanceTimersByTime(20_000);
    expect(mockNotify).not.toHaveBeenCalled();
    expect(preview().recordingId).toBe("a");
});
