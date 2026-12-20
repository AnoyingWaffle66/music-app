import type { Track } from "@music/shared-types";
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

let snapshot = initial();

function setSnapshot(change: Partial<PlayerSnapshot>): void {
    snapshot = { ...snapshot, ...change };
    listeners.forEach(listener => listener());
}
const listeners = new Set<() => void>();

/** The queue the player shows (QueuePanel and the player read it). */
let upcoming: Track[] = [];

export const fakePlayer = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
    set: setSnapshot,
    reset(): void {
        snapshot = initial();
        upcoming = [];
        listeners.clear();
        for (const value of Object.values(fakePlayer)) {
            if (jest.isMockFunction(value)) value.mockClear();
        }
    },
    setUpcoming(tracks: Track[]) {
        upcoming = tracks;
    },
    upcoming: () => upcoming,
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
    playSource: jest.fn(async (..._args: unknown[]) => {}),
    playTracks: jest.fn(async (..._args: unknown[]) => {}),
    playShuffled: jest.fn(async (..._args: unknown[]) => {}),
    enqueue: jest.fn((..._args: unknown[]) => {}),
    playNext: jest.fn((..._args: unknown[]) => {}),
    enqueueNext: jest.fn((..._args: unknown[]) => {}),
    removeTrack: jest.fn((..._args: unknown[]) => {}),
    save: jest.fn(),
    restore: jest.fn(),
};
