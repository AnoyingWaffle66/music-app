import type { OnlineTrack } from "@music/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../enums/PlaybackState";
import type { PlaybackControllerDesktop } from "../playback-controller";
import { flush } from "../test/fixtures";
import { invokeCalls, onInvoke } from "../test/tauri";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

/** A stand-in for the webview's audio element. */
class FakeAudio extends EventTarget {
    static last: FakeAudio;
    static failUrls = new Set<string>();
    src = "";
    volume = 1;
    currentTime = 0;
    duration = NaN;
    preload = "";
    paused = true;
    constructor() {
        super();
        FakeAudio.last = this;
    }
    play = vi.fn(async () => {
        if (FakeAudio.failUrls.has(this.src)) throw new Error("expired");
        this.paused = false;
    });
    pause = vi.fn(() => {
        this.paused = true;
    });
    load = vi.fn();
    removeAttribute(name: string) {
        if (name === "src") this.src = "";
    }
}

function fakePlayer(state = PlaybackState.PLAYING, volume = 0.5) {
    const listeners = new Set<() => void>();
    const snapshot = { state, volume };
    return {
        snapshot,
        listeners,
        getSnapshot: () => snapshot,
        subscribe: (l: () => void) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        pause: vi.fn(async () => {
            snapshot.state = PlaybackState.PAUSED;
        }),
        resume: vi.fn(async () => {}),
        emit() {
            listeners.forEach(l => l());
        },
    };
}

const result = (id: string, previewUrl: string | null = `https://cdn/${id}.mp3`) => ({ recordingId: id, title: id, previewUrl }) as OnlineTrack;

let m: typeof import("./preview-player");
const state = () => m.usePreviewStore.getState();

beforeEach(async () => {
    vi.stubGlobal("Audio", FakeAudio);
    FakeAudio.failUrls.clear();
    vi.resetModules();
    m = await import("./preview-player");
});

afterEach(() => vi.unstubAllGlobals());

describe("playPreview", () => {
    it("pauses the main player, plays the preview, then resumes", async () => {
        const player = fakePlayer();
        await m.playPreview(result("a"), player as unknown as PlaybackControllerDesktop);
        expect(player.pause).toHaveBeenCalled();
        expect(FakeAudio.last.src).toBe("https://cdn/a.mp3");
        expect(FakeAudio.last.volume).toBe(0.5);
        expect(state()).toEqual({ playingId: "a", loading: false, progress: 0 });

        FakeAudio.last.currentTime = 15;
        FakeAudio.last.dispatchEvent(new Event("timeupdate"));
        expect(state().progress).toBe(0.5);
        FakeAudio.last.duration = 10;
        FakeAudio.last.dispatchEvent(new Event("timeupdate"));
        expect(state().progress).toBe(1);

        FakeAudio.last.dispatchEvent(new Event("ended"));
        expect(state().playingId).toBeNull();
        expect(player.resume).toHaveBeenCalled();
        FakeAudio.last.dispatchEvent(new Event("timeupdate"));
        expect(state().progress).toBe(0);
    });

    it("keeps the main player paused if it wasn't playing", async () => {
        const player = fakePlayer(PlaybackState.PAUSED, 3);
        await m.playPreview(result("a"), player as never);
        expect(player.pause).not.toHaveBeenCalled();
        expect(FakeAudio.last.volume).toBe(1);
        m.stopPreview();
        expect(player.resume).not.toHaveBeenCalled();
    });

    it("follows the main volume and stops when the main player starts", async () => {
        const player = fakePlayer();
        await m.playPreview(result("a"), player as never);
        player.snapshot.volume = -1;
        player.emit();
        expect(FakeAudio.last.volume).toBe(0);
        player.snapshot.state = PlaybackState.PLAYING;
        player.emit();
        expect(state().playingId).toBeNull();
        expect(player.resume).not.toHaveBeenCalled();
    });

    it("keeps the first resume decision when switching previews", async () => {
        const player = fakePlayer();
        await m.playPreview(result("a"), player as never);
        await m.playPreview(result("b"), player as never);
        expect(player.pause).toHaveBeenCalledTimes(1);
        expect(state().playingId).toBe("b");
        m.stopPreview();
        expect(player.resume).toHaveBeenCalledTimes(1);
    });

    it("skips results without a preview", async () => {
        await m.playPreview(result("a", null), fakePlayer() as never);
        expect(state().playingId).toBeNull();
    });

    it("fetches a fresh link when the cached one expired", async () => {
        FakeAudio.failUrls.add("https://cdn/a.mp3");
        onInvoke("online_preview_url", "https://cdn/fresh.mp3");
        await m.playPreview(result("a"), fakePlayer() as never);
        expect(invokeCalls("online_preview_url")).toEqual([{ recordingId: "a" }]);
        expect(FakeAudio.last.src).toBe("https://cdn/fresh.mp3");
        expect(state().loading).toBe(false);
    });

    it("gives up when no fresh link works", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        FakeAudio.failUrls.add("https://cdn/a.mp3");
        onInvoke("online_preview_url", null);
        const player = fakePlayer();
        await m.playPreview(result("a"), player as never);
        expect(state().playingId).toBeNull();
        expect(error).toHaveBeenCalled();
        expect(player.resume).toHaveBeenCalled();
        error.mockRestore();
    });

    it("drops a start replaced by a newer one at every step", async () => {
        const player = fakePlayer();
        // Replaced while pausing the main player.
        const first = m.playPreview(result("a"), player as never);
        const second = m.playPreview(result("b"), player as never);
        await Promise.all([first, second]);
        expect(state().playingId).toBe("b");

        // Replaced while the first link fails.
        FakeAudio.failUrls.add("https://cdn/c.mp3");
        let release!: (v: string) => void;
        onInvoke("online_preview_url", () => new Promise(r => (release = r)));
        const c = m.playPreview(result("c"), player as never);
        await vi.waitFor(() => expect(release).toBeDefined());
        m.stopPreview();
        release("https://cdn/late.mp3");
        await c;
        expect(FakeAudio.last.src).toBe("");

        // Replaced right as play() fails.
        FakeAudio.failUrls.add("https://cdn/d.mp3");
        const d = m.playPreview(result("d"), player as never);
        m.stopPreview();
        await d;
        await flush();
        expect(state().playingId).toBeNull();
    });

    it("drops a replaced start whose fresh link also fails", async () => {
        FakeAudio.failUrls.add("https://cdn/a.mp3");
        let reject!: (e: unknown) => void;
        onInvoke("online_preview_url", () => new Promise((_, r) => (reject = r)));
        const a = m.playPreview(result("a"), fakePlayer(PlaybackState.PAUSED) as never);
        await vi.waitFor(() => expect(reject).toBeDefined());
        await m.playPreview(result("b"), fakePlayer(PlaybackState.PAUSED) as never);
        reject(new Error("x"));
        await a;
        expect(state().playingId).toBe("b");
    });
});

describe("togglePreview", () => {
    it("starts and stops the same result", async () => {
        const player = fakePlayer(PlaybackState.PAUSED);
        m.togglePreview(result("a"), player as never);
        await vi.waitFor(() => expect(state()).toMatchObject({ playingId: "a", loading: false }));
        m.togglePreview(result("a"), player as never);
        expect(state().playingId).toBeNull();
    });

    it("stops safely before anything played", () => {
        m.stopPreview();
        expect(state().playingId).toBeNull();
    });
});
