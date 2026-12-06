import type { ApiClient, PlaybackReport } from "@music/api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { livePosition, reportPlayback, type SyncedPlayer } from "./playback-report";

function fakePlayer() {
    const listeners = new Set<() => void>();
    const state = { trackId: "a" as string | null, playing: true, position: 0, duration: 200, version: 1 };
    const player: SyncedPlayer = {
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        report: () => ({ trackId: state.trackId, playing: state.playing }) as PlaybackReport,
        status: () => ({ trackId: state.trackId, playing: state.playing, position: state.position, duration: state.duration }),
        queueVersion: () => state.version,
    };
    const emit = (change: Partial<typeof state> = {}) => {
        Object.assign(state, change);
        listeners.forEach(l => l());
    };
    return { player, state, emit, listeners };
}

let api: { reportPlayback: ReturnType<typeof vi.fn>; recordPlay: ReturnType<typeof vi.fn> };
let enabled: boolean;
const options = () => ({ enabled: () => enabled, client: async () => api as unknown as ApiClient });

beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    enabled = true;
    api = { reportPlayback: vi.fn().mockResolvedValue(undefined), recordPlay: vi.fn().mockResolvedValue(undefined) };
});
afterEach(() => vi.useRealTimers());

/** Plays `seconds` of the song in one-second ticks. */
async function play(emit: (c: object) => void, state: { position: number }, seconds: number) {
    for (let i = 0; i < seconds; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        emit({ position: state.position + 1 });
    }
}

describe("reportPlayback", () => {
    it("reports a change once a burst settles", async () => {
        const { player, emit } = fakePlayer();
        reportPlayback(player, options());
        emit();
        emit({ playing: false });
        emit({ playing: true });
        await vi.advanceTimersByTimeAsync(799);
        expect(api.reportPlayback).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(api.reportPlayback).toHaveBeenCalledTimes(1);
        expect(api.reportPlayback).toHaveBeenCalledWith({ trackId: "a", playing: true });
    });

    it("doesn't report plain progress, but does seeks, queue changes and heartbeats", async () => {
        const { player, state, emit } = fakePlayer();
        reportPlayback(player, options());
        emit();
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).toHaveBeenCalledTimes(1);

        await play(emit, state, 5);
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).toHaveBeenCalledTimes(1);

        emit({ position: 100 }); // a seek
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).toHaveBeenCalledTimes(2);

        emit({ version: 2 }); // the queue changed
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).toHaveBeenCalledTimes(3);

        await play(emit, state, 31); // heartbeat while playing
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).toHaveBeenCalledTimes(4);
    });

    it("sends nothing while disabled and survives offline errors", async () => {
        const { player, emit } = fakePlayer();
        reportPlayback(player, options());
        enabled = false;
        emit({ playing: false });
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).not.toHaveBeenCalled();

        enabled = true;
        api.reportPlayback.mockRejectedValueOnce(new Error("offline"));
        emit({ playing: true });
        await vi.advanceTimersByTimeAsync(800);
        expect(api.reportPlayback).toHaveBeenCalledTimes(1);
    });

    it("records a listen after 30 seconds of playing, once", async () => {
        const { player, state, emit } = fakePlayer();
        reportPlayback(player, options());
        emit();
        await play(emit, state, 29);
        expect(api.recordPlay).not.toHaveBeenCalled();
        await play(emit, state, 1);
        expect(api.recordPlay).toHaveBeenCalledWith("a");
        await play(emit, state, 40);
        expect(api.recordPlay).toHaveBeenCalledTimes(1);
    });

    it("counts half of a short song, and 30 seconds when the length is unknown", async () => {
        const short = fakePlayer();
        short.state.duration = 20;
        reportPlayback(short.player, options());
        short.emit();
        await play(short.emit, short.state, 10);
        expect(api.recordPlay).toHaveBeenCalledTimes(1);

        const unknown = fakePlayer();
        unknown.state.duration = 0;
        unknown.state.trackId = "b";
        reportPlayback(unknown.player, options());
        unknown.emit();
        await play(unknown.emit, unknown.state, 29);
        expect(api.recordPlay).toHaveBeenCalledTimes(1);
        await play(unknown.emit, unknown.state, 1);
        expect(api.recordPlay).toHaveBeenLastCalledWith("b");
    });

    it("doesn't count seeking, pausing or a new song's time", async () => {
        const { player, state, emit } = fakePlayer();
        reportPlayback(player, options());
        emit();
        emit({ position: 60 }); // seek forward
        emit({ playing: false });
        emit({ position: 61 }); // ticks while paused
        emit({ position: 62 });
        emit({ playing: true });
        await play(emit, state, 20);
        emit({ trackId: "b", position: 0 }); // starts over for b
        await play(emit, state, 20);
        expect(api.recordPlay).not.toHaveBeenCalled();
        await play(emit, state, 10);
        expect(api.recordPlay).toHaveBeenCalledWith("b");
    });

    it("tries again after a failed record, and not while disabled or without a song", async () => {
        const { player, state, emit } = fakePlayer();
        reportPlayback(player, options());
        api.recordPlay.mockRejectedValueOnce(new Error("offline"));
        emit();
        await play(emit, state, 30);
        expect(api.recordPlay).toHaveBeenCalledTimes(1);
        await play(emit, state, 1);
        expect(api.recordPlay).toHaveBeenCalledTimes(2);

        const off = fakePlayer();
        off.state.trackId = null;
        reportPlayback(off.player, options());
        off.emit();
        await play(off.emit, off.state, 40);
        expect(api.recordPlay).toHaveBeenCalledTimes(2);
    });

    it("stops listening and cancels a pending report", async () => {
        const { player, emit, listeners } = fakePlayer();
        const stop = reportPlayback(player, options());
        emit();
        stop();
        expect(listeners.size).toBe(0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(api.reportPlayback).not.toHaveBeenCalled();
        // Stopping with nothing pending is fine too.
        reportPlayback(player, options())();
    });
});

describe("livePosition", () => {
    const report = (fields: Partial<PlaybackReport>) => ({ position: 10, positionAt: 1000, duration: 100, playing: true, ...fields }) as PlaybackReport;

    it("moves on while playing, capped at the duration", () => {
        expect(livePosition(report({}), 6000)).toBe(15);
        expect(livePosition(report({}), 1_000_000)).toBe(100);
    });

    it("stands still while paused, and isn't capped without a duration", () => {
        expect(livePosition(report({ playing: false }), 6000)).toBe(10);
        expect(livePosition(report({ duration: 0 }), 1_000_000)).toBe(1009);
        expect(typeof livePosition(report({ playing: false }))).toBe("number");
    });
});
