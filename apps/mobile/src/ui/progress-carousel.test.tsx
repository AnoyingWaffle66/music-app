jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));

import type { Track } from "@music/shared-types";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react-native";
import { StyleSheet, Text } from "react-native";
import { GestureHandlerRootView, State } from "react-native-gesture-handler";
import { fireGestureHandler } from "react-native-gesture-handler/jest-utils";
import * as Reanimated from "react-native-reanimated";
import { fakePlayer } from "../../test/fake-player";
import { gestures, recordGestures } from "../../test/gestures";
import { byProps } from "../../test/queries";
import { TrackCarousel } from "./gestures/TrackCarousel";
import { MiniProgress, ProgressFill, useProgress, type PlayerTiming } from "./PlayerProgress";

/** The frame callback, run by hand (the mock never runs it). */
const frame = { callback: null as (() => void) | null, active: false };
(Reanimated as unknown as { useFrameCallback: unknown }).useFrameCallback = (callback: () => void) => {
    frame.callback = callback;
    return { setActive: (on: boolean) => void (frame.active = on) };
};

const song = (id: string): Track => ({ id, title: `Song ${id}`, sourceId: "s", uri: `${id}.m4a` });
let now = Date.UTC(2030, 0, 1);

beforeEach(() => {
    fakePlayer.reset();
    recordGestures();
    frame.callback = null;
    frame.active = false;
    jest.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => jest.restoreAllMocks());

describe("useProgress", () => {
    const timing = (change: Partial<PlayerTiming> = {}): PlayerTiming => ({ position: 30, positionAt: now, duration: 120, playing: false, ...change });
    const progress = async (t: PlayerTiming, held: number | null = null) => (await renderHook(() => useProgress(t, held))).result.current;

    it("is where a paused song is", async () => {
        expect((await progress(timing())).get()).toBe(0.25);
        expect(frame.active).toBe(false);
    });

    it("counts the time since the last tick while playing, and moves on in steps", async () => {
        const p = await progress(timing({ playing: true, positionAt: now - 6000 }));
        expect(p.get()).toBe(0.3);
        expect(frame.active).toBe(true);
        now += 600;
        frame.callback!();
        expect(p.get()).toBe(0.305);
        // Less than a step later: unchanged.
        now += 50;
        frame.callback!();
        expect(p.get()).toBe(0.305);
    });

    it("stops at the end", async () => {
        const p = await progress(timing({ playing: true, position: 119, positionAt: now - 5000 }));
        expect(p.get()).toBe(1);
        expect(frame.active).toBe(false);
    });

    it("doesn't run past the end between ticks", async () => {
        const p = await progress(timing({ playing: true, position: 119 }));
        now += 10_000;
        frame.callback!();
        expect(p.get()).toBe(1);
    });

    it("is pinned where it's held, and at the start without a length", async () => {
        expect((await progress(timing({ playing: true }), 0.8)).get()).toBe(0.8);
        expect(frame.active).toBe(false);
        expect((await progress(timing({ duration: 0, playing: true }))).get()).toBe(0);
        expect(frame.active).toBe(false);
    });

    it("ignores frames before it knows the song's length", async () => {
        const p = await progress(timing({ duration: 0 }));
        frame.callback!();
        expect(p.get()).toBe(0);
    });

    it("stops moving when unmounted", async () => {
        const { unmount } = await renderHook(() => useProgress(timing({ playing: true })));
        expect(frame.active).toBe(true);
        await unmount();
        expect(frame.active).toBe(false);
    });
});

describe("progress bars", () => {
    const translateX = (element: { props: { style: unknown } }) =>
        (StyleSheet.flatten(element.props.style as never) as { transform: { translateX: number }[] }).transform[0].translateX;

    it("fills the bar by sliding it in from the left", async () => {
        function Bar({ value }: { value: number }) {
            const progress = Reanimated.useSharedValue(value);
            return <ProgressFill progress={progress} width={200} height={4} color="red" />;
        }
        await render(<Bar value={0.25} />);
        expect(translateX(screen.toJSON() as never)).toBe(-150);
    });

    it("follows the player in the mini player", async () => {
        fakePlayer.set({ position: 60, positionAt: now, duration: 120, playing: false });
        await render(<MiniProgress />);
        await fireEvent(byProps({ onLayout: Function }), "layout", { nativeEvent: { layout: { width: 300, height: 2, x: 0, y: 0 } } });
        const fill = (screen.toJSON() as unknown as { children: { props: { style: unknown } }[] }).children[0];
        expect(translateX(fill)).toBe(-150);
    });
});

describe("TrackCarousel", () => {
    const [a, b, c] = ["a", "b", "c"].map(song);
    const ui = (props: { current: Track; previous: Track | null; next: Track | null; onSwipeEnd?: () => void }) => (
        <GestureHandlerRootView>
            <TrackCarousel width={300} render={track => <Text>{track.title}</Text>} {...props} />
        </GestureHandlerRootView>
    );
    const swipe = (translationX: number, velocityX = 0) =>
        act(async () =>
            fireGestureHandler(gestures.latest("Pan"), [
                { state: State.BEGAN, translationX: 0 },
                { state: State.ACTIVE, translationX: 0 },
                { state: State.ACTIVE, translationX, velocityX },
                { state: State.END, translationX, velocityX },
            ]),
        );
    const left = (title: string) => (screen.getAllByText(title).at(-1)!.parent!.props as { style: { left: number } }).style.left;

    it("shows the song between its neighbours", async () => {
        await render(ui({ current: b, previous: a, next: c }));
        expect(left("Song a")).toBe(-300);
        expect(left("Song b")).toBe(0);
        expect(left("Song c")).toBe(300);
    });

    it("shows a neighbour that's the same song only once", async () => {
        await render(ui({ current: a, previous: a, next: a }));
        // One panel, plus the invisible one sizing the strip.
        expect(screen.getAllByText("Song a")).toHaveLength(2);
        await render(ui({ current: a, previous: b, next: b }));
        expect(screen.getAllByText("Song b")).toHaveLength(1);
    });

    it("goes to the next song past a quarter of the width to the left, or with a flick", async () => {
        const onSwipeEnd = jest.fn();
        await render(ui({ current: b, previous: a, next: c, onSwipeEnd }));
        await swipe(-80);
        expect(fakePlayer.next).toHaveBeenCalledTimes(1);
        expect(onSwipeEnd).toHaveBeenCalledTimes(1);
        await swipe(-20, -900);
        expect(fakePlayer.next).toHaveBeenCalledTimes(2);
    });

    it("goes back past a quarter of the width to the right, or with a flick", async () => {
        await render(ui({ current: b, previous: a, next: c }));
        await swipe(80);
        expect(fakePlayer.previous).toHaveBeenCalledWith({ restart: false });
        await swipe(20, 900);
        expect(fakePlayer.previous).toHaveBeenCalledTimes(2);
    });

    it("springs back from a short swipe", async () => {
        await render(ui({ current: b, previous: a, next: c }));
        await swipe(-70);
        await swipe(70);
        await swipe(-20, -500);
        expect(fakePlayer.next).not.toHaveBeenCalled();
        expect(fakePlayer.previous).not.toHaveBeenCalled();
    });

    it("can't go past the ends of the queue", async () => {
        await render(ui({ current: b, previous: null, next: null }));
        // Dragged a long way, it only gives a little (a fifth).
        await swipe(-1000, -2000);
        await swipe(1000, 2000);
        expect(fakePlayer.next).not.toHaveBeenCalled();
        expect(fakePlayer.previous).not.toHaveBeenCalled();
    });

    it("slides along when the song changes elsewhere, keeping each song's panel in place", async () => {
        const { rerender } = await render(ui({ current: b, previous: a, next: c }));
        await rerender(ui({ current: c, previous: b, next: a }));
        expect(left("Song b")).toBe(0);
        expect(left("Song c")).toBe(300);
        expect(left("Song a")).toBe(600);
        await rerender(ui({ current: b, previous: a, next: c }));
        expect(left("Song b")).toBe(0);
        // A song that wasn't a neighbour takes the current place.
        await rerender(ui({ current: song("z"), previous: null, next: null }));
        expect(left("Song z")).toBe(0);
    });

    it("slides back after a swipe at the end of the queue changes nothing", async () => {
        jest.useFakeTimers({ doNotFake: ["requestAnimationFrame", "queueMicrotask", "nextTick", "setImmediate"] });
        const spring = jest.spyOn(Reanimated, "withSpring");
        fakePlayer.set({ track: b });
        await render(ui({ current: b, previous: a, next: c }));
        await swipe(-200);
        expect(fakePlayer.next).toHaveBeenCalled();
        await act(async () => jest.advanceTimersByTime(400));
        // Back to where it rested (-0 or 0).
        expect(spring.mock.calls.map(([to]) => (to as number) + 0)).toEqual([0]);
        // When the song did change, nothing to slide back.
        spring.mockClear();
        await swipe(-200);
        fakePlayer.set({ track: c });
        await act(async () => jest.advanceTimersByTime(400));
        expect(spring).not.toHaveBeenCalled();
        jest.useRealTimers();
    });
});
