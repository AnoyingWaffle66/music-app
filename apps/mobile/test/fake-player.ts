import { PlaybackQueue } from "@music/queue";
import type { PlayerSnapshot } from "../src/playback/controller";

/**
 * A stand-in for the playback controller, for screen and component tests:
 * `fakePlayer.set(change)` changes what it shows, and every action is a
 * jest.fn. Use with
 * `jest.mock("…/playback/controller", () => ({ player: require("…/test/fake-player").fakePlayer }))`.
 */

const initial = (): PlayerSnapshot => ({
    track: null,
    playing: false,
    loading: false,
    position: 0,
    positionAt: 0,
    duration: 0,
    queueVersion: 0,
    next: null,
    previous: null,
    shuffle: false,
    looping: true,
    repeatOne: false,
    sleep: { kind: "off" },
    source: null,
});

const listeners = new Set<() => void>();
let snapshot = initial();

function setSnapshot(change: Partial<PlayerSnapshot>): void {
    snapshot = { ...snapshot, ...change };
    listeners.forEach(listener => listener());
}

export const fakePlayer = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
    set: setSnapshot,
    /** A real queue (QueuePanel and the player screen read it); bump `queueVersion` after changing it. */
    queue: new PlaybackQueue(),
    reset(): void {
        snapshot = initial();
        fakePlayer.queue = new PlaybackQueue();
        listeners.clear();
        for (const value of Object.values(fakePlayer)) {
            if (jest.isMockFunction(value)) value.mockClear();
        }
    },
    play: jest.fn(),
    pause: jest.fn(),
    toggle: jest.fn(),
    next: jest.fn(async () => {}),
    previous: jest.fn(async () => {}),
    seek: jest.fn(async (_seconds: number) => {}),
    setSleep: jest.fn((sleep: PlayerSnapshot["sleep"]) => setSnapshot({ sleep })),
    setShuffle: jest.fn((shuffle: boolean) => setSnapshot({ shuffle })),
    setLooping: jest.fn((looping: boolean) => setSnapshot({ looping })),
    setRepeatOne: jest.fn((repeatOne: boolean) => setSnapshot({ repeatOne })),
    cycleRepeat: jest.fn(),
    playSource: jest.fn(async (..._args: unknown[]) => {}),
    playTracks: jest.fn(async (..._args: unknown[]) => {}),
    playShuffled: jest.fn(async (..._args: unknown[]) => {}),
    enqueue: jest.fn((..._args: unknown[]) => {}),
    playNext: jest.fn((..._args: unknown[]) => {}),
    enqueueNext: jest.fn((..._args: unknown[]) => {}),
    removeTrack: jest.fn((..._args: unknown[]) => {}),
    select: jest.fn(async (_index: number) => {}),
    playQueued: jest.fn(async (_entryId: string) => {}),
    removeQueued: jest.fn((_entryId: string) => {}),
    moveQueued: jest.fn((_entryId: string, _to: number) => {}),
    moveUpcoming: jest.fn((_from: number, _to: number) => {}),
    queueUpcoming: jest.fn((_index: number, _position: number) => {}),
    removeUpcoming: jest.fn((_index: number) => {}),
    save: jest.fn(),
    restore: jest.fn(),
};
