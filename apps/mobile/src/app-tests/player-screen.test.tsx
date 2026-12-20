// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("expo-router", () => ({ router: { push: jest.fn(), navigate: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) } }));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
jest.mock("../library/collections-store", () => ({ setLiked: jest.fn(async () => {}), useCollections: mockStore({ likedIds: new Set() }) }));
// The parts with their own tests, as stand-ins that show what they were given.
const mockParts = { carousel: null as null | Record<string, unknown>, queue: null as null | Record<string, unknown> };
jest.mock("../ui/gestures/TrackCarousel", () => ({
    TrackCarousel: (props: Record<string, unknown>) => {
        mockParts.carousel = props;
        return (props.render as (...args: unknown[]) => unknown)(props.current);
    },
}));
jest.mock("../ui/QueuePanel", () => ({
    QueuePanel: (props: Record<string, unknown>) => {
        mockParts.queue = props;
        return null;
    },
}));
jest.mock("../ui/Cover", () => ({ Cover: ({ trackId }: { trackId: string }) => mockElement("Text", null, `cover:${trackId}`) }));
jest.mock("../ui/Marquee", () => ({ Marquee: ({ text }: { text: string }) => mockElement("Text", null, text) }));
jest.mock("../ui/SeekBar", () => ({ SeekBar: () => null }));
jest.mock("../ui/SleepTimer", () => ({ SleepTimerButton: () => null }));
jest.mock("../ui/search-query", () => ({ searchFor: jest.fn() }));
jest.mock("../ui/track-sheet", () => ({ openTrackSheet: jest.fn() }));
const mockAmbient = { ambient: false, hold: jest.fn(), release: jest.fn() };
jest.mock("../ui/use-ambient", () => ({ useAmbient: () => mockAmbient }));

import type { PlaybackSource, Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { router } from "expo-router";
import { BackHandler, StyleSheet } from "react-native";
import { GestureHandlerRootView, State } from "react-native-gesture-handler";
import { fireGestureHandler } from "react-native-gesture-handler/jest-utils";
import { fakePlayer } from "../../test/fake-player";
import { gestures, recordGestures } from "../../test/gestures";
import { allByProps, byProps } from "../../test/queries";
import PlayerScreen from "../app/player";
import { setLiked, useCollections } from "../library/collections-store";
import { searchFor } from "../ui/search-query";
import { openTrackSheet } from "../ui/track-sheet";

const song = (id: string, change: Partial<Track> = {}): Track => ({ id, title: `Song ${id}`, artist: "Band", album: "Album", sourceId: "s", uri: `${id}.m4a`, ...change });
const [a, b, c] = ["a", "b", "c"].map(id => song(id));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const flush = () => act(async () => {});

let backHandler: (() => boolean) | null;

beforeEach(() => {
    jest.clearAllMocks();
    fakePlayer.reset();
    recordGestures();
    mockParts.carousel = null;
    mockParts.queue = null;
    mockAmbient.ambient = false;
    (useCollections as unknown as { setState: (s: object) => void }).setState({ likedIds: new Set() });
    backHandler = null;
    jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, handler) => {
        backHandler = handler as () => boolean;
        return { remove: () => void (backHandler = null) };
    });
});
afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

const show = async () => {
    await render(
        <GestureHandlerRootView>
            <PlayerScreen />
        </GestureHandlerRootView>,
    );
    await flush();
};

describe("the song playing", () => {
    it("says when nothing is playing", async () => {
        await show();
        expect(screen.getByText("Nothing playing")).toBeOnTheScreen();
        // Nothing to open.
        await press("icon:more-vert");
        expect(openTrackSheet).not.toHaveBeenCalled();
    });

    it("shows the song with its neighbours on the carousel", async () => {
        fakePlayer.set({ track: b, previous: a, next: c });
        await show();
        expect(screen.getByText("Song b")).toBeOnTheScreen();
        expect(screen.getByText("Band · Album")).toBeOnTheScreen();
        expect(screen.getByText("cover:b")).toBeOnTheScreen();
        expect(mockParts.carousel).toMatchObject({ current: b, previous: a, next: c });
    });

    it("words an unknown artist", async () => {
        fakePlayer.set({ track: song("x", { artist: undefined, album: undefined }) });
        await show();
        expect(screen.getByText("Unknown artist")).toBeOnTheScreen();
    });

    it("opens the song's actions", async () => {
        fakePlayer.set({ track: b });
        await show();
        await press("icon:more-vert");
        expect(openTrackSheet).toHaveBeenCalledWith(b);
    });

    it("likes and unlikes the song", async () => {
        fakePlayer.set({ track: b });
        await show();
        await press("icon:favorite-border");
        expect(setLiked).toHaveBeenCalledWith("b", true);
        await act(async () => (useCollections as unknown as { setState: (s: object) => void }).setState({ likedIds: new Set(["b"]) }));
        await press("icon:favorite");
        expect(setLiked).toHaveBeenCalledWith("b", false);
    });
});

describe("the controls", () => {
    beforeEach(() => fakePlayer.set({ track: b }));

    it("plays, pauses and skips", async () => {
        await show();
        await press("icon:play-arrow");
        expect(fakePlayer.toggle).toHaveBeenCalled();
        await press("icon:skip-previous");
        expect(fakePlayer.previous).toHaveBeenCalled();
        await press("icon:skip-next");
        expect(fakePlayer.next).toHaveBeenCalled();
        await act(async () => fakePlayer.set({ playing: true }));
        expect(screen.getByText("icon:pause")).toBeOnTheScreen();
    });

    it("spins while a song loads", async () => {
        fakePlayer.set({ loading: true });
        await show();
        expect(screen.queryByText("icon:play-arrow")).toBeNull();
        expect(screen.container.queryAll(node => node.type === "ActivityIndicator")).toHaveLength(1);
    });

    it("shuffles and cycles repeat, saying which repeat is on", async () => {
        await show();
        await press("icon:shuffle");
        expect(fakePlayer.setShuffle).toHaveBeenCalledWith(true);
        await press("icon:shuffle");
        expect(fakePlayer.setShuffle).toHaveBeenLastCalledWith(false);
        expect(screen.getByLabelText("Repeat the queue")).toBeOnTheScreen();
        await fireEvent.press(screen.getByLabelText("Repeat the queue"));
        expect(fakePlayer.cycleRepeat).toHaveBeenCalled();
        await act(async () => fakePlayer.set({ looping: false, repeatOne: true }));
        expect(screen.getByLabelText("Repeat this song")).toBeOnTheScreen();
        expect(screen.getByText("icon:repeat-one")).toBeOnTheScreen();
        await act(async () => fakePlayer.set({ looping: false, repeatOne: false }));
        expect(screen.getByLabelText("Repeat off")).toBeOnTheScreen();
    });

    it("lets touches through the hidden controls in ambient mode", async () => {
        mockAmbient.ambient = true;
        await show();
        const controls = screen.getByText("icon:shuffle").parent!.parent!;
        expect(controls.props.pointerEvents).toBe("none");
    });

    it("holds ambient mode while a finger is down, and lets go when the last one lifts", async () => {
        await show();
        const root = byProps({ onTouchStart: Function });
        await fireEvent(root, "touchStart");
        expect(mockAmbient.hold).toHaveBeenCalled();
        await fireEvent(root, "touchEnd", { nativeEvent: { touches: [{}] } });
        expect(mockAmbient.release).not.toHaveBeenCalled();
        await fireEvent(root, "touchEnd", { nativeEvent: { touches: [] } });
        expect(mockAmbient.release).toHaveBeenCalled();
    });

    it("lets go of ambient mode when the artwork is swiped", async () => {
        await show();
        await act(async () => (mockParts.carousel!.onSwipeEnd as () => void)());
        expect(mockAmbient.release).toHaveBeenCalled();
    });
});

describe("where the songs come from", () => {
    const from = async (source: PlaybackSource) => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate", "requestAnimationFrame"] });
        fakePlayer.set({ track: b, source });
        await show();
        await press(`Playing from ${source.name}`);
        // The player closes, then the source opens.
        expect(router.back).toHaveBeenCalled();
        await act(async () => jest.advanceTimersByTime(250));
    };

    it("opens a playlist", async () => {
        await from({ kind: "playlist", id: "p1", name: "Mix" });
        expect(router.push).toHaveBeenCalledWith({ pathname: "/playlist/[id]", params: { id: "p1" } });
    });

    it("opens Liked Songs and history", async () => {
        await from({ kind: "liked", name: "Liked Songs" });
        expect(router.push).toHaveBeenCalledWith({ pathname: "/playlist/[id]", params: { id: "liked" } });
    });

    it("opens history", async () => {
        await from({ kind: "history", name: "Recently played" });
        expect(router.push).toHaveBeenCalledWith({ pathname: "/playlist/[id]", params: { id: "history" } });
    });

    it("searches again for a search's songs", async () => {
        await from({ kind: "search", name: "“daft punk”" });
        expect(searchFor).toHaveBeenCalledWith("daft punk");
        expect(router.navigate).toHaveBeenCalledWith("/");
    });

    it("shows the whole library for its songs", async () => {
        await from({ kind: "library", name: "All Songs" });
        expect(searchFor).toHaveBeenCalledWith("");
        expect(router.navigate).toHaveBeenCalledWith("/");
    });

    it("says nothing without a source", async () => {
        fakePlayer.set({ track: b });
        await show();
        expect(screen.queryByText(/Playing from/)).toBeNull();
    });
});

describe("closing and the queue", () => {
    beforeEach(() => fakePlayer.set({ track: b }));

    const pan = (translationY: number, velocityY = 0) =>
        act(async () =>
            fireGestureHandler(gestures.latest("Pan"), [
                { state: State.BEGAN, translationY: 0 },
                { state: State.ACTIVE, translationY: 0 },
                { state: State.ACTIVE, translationY, velocityY },
                { state: State.END, translationY, velocityY },
            ]),
        );

    it("closes from its button, going back", async () => {
        await show();
        await press("icon:keyboard-arrow-down");
        await flush();
        expect(router.back).toHaveBeenCalled();
    });

    it("stays when there's nowhere to go back to", async () => {
        (router.canGoBack as jest.Mock).mockReturnValueOnce(false);
        await show();
        await press("icon:keyboard-arrow-down");
        await flush();
        expect(router.back).not.toHaveBeenCalled();
    });

    it("closes when pulled down far enough or flicked, and springs back otherwise", async () => {
        await show();
        await pan(60);
        await flush();
        expect(router.back).not.toHaveBeenCalled();
        await pan(200);
        await flush();
        expect(router.back).toHaveBeenCalledTimes(1);
        await pan(30, 1200);
        await flush();
        expect(router.back).toHaveBeenCalledTimes(2);
        // A pull lets go of ambient mode once it's over.
        expect(mockAmbient.release).toHaveBeenCalled();
    });

    it("builds the queue when first pulled up, and opens it past a share of the screen", async () => {
        await show();
        expect(mockParts.queue!.active).toBe(false);
        await pan(-50);
        expect(mockParts.queue!.active).toBe(true);
        // Not far enough: back down.
        expect((mockParts.queue!.sheet as { get: () => number }).get()).toBe(0);
        await pan(-400);
        expect((mockParts.queue!.sheet as { get: () => number }).get()).toBe(1);
        await pan(-20, -900);
        expect((mockParts.queue!.sheet as { get: () => number }).get()).toBe(1);
    });

    it("opens the queue from its button, and closes it with back before closing the player", async () => {
        await show();
        await fireEvent.press(screen.getByLabelText("Queue"));
        expect(mockParts.queue!.active).toBe(true);
        expect(backHandler!()).toBe(true);
        await flush();
        expect(router.back).not.toHaveBeenCalled();
        expect(backHandler!()).toBe(true);
        await flush();
        expect(router.back).toHaveBeenCalled();
    });

    it("opens and closes the queue as the panel asks", async () => {
        await show();
        await act(async () => (mockParts.queue!.onOpen as () => void)());
        expect((mockParts.queue!.sheet as { get: () => number }).get()).toBe(1);
        await act(async () => (mockParts.queue!.onClose as () => void)());
        expect((mockParts.queue!.sheet as { get: () => number }).get()).toBe(0);
    });

    it("moves the artwork to the middle in ambient mode, by where it was laid out", async () => {
        mockAmbient.ambient = true;
        await show();
        const root = byProps({ onTouchStart: Function });
        await fireEvent(root, "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 900 } } });
        // The screen, then the body under the top bar, then the artwork group in it.
        const [, body, group] = allByProps({ onLayout: Function });
        await fireEvent(body, "layout", { nativeEvent: { layout: { x: 0, y: 80, width: 400, height: 600 } } });
        await fireEvent(group, "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 500 } } });
        // Laid out again the same: nothing changes.
        await fireEvent(group, "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 500 } } });
        // The 420-point artwork's middle (80 + 210 down) goes to the screen's (450): 160 down, which fits above the bottom.
        const translateY = () => (StyleSheet.flatten(allByProps({ onLayout: Function })[2].props.style) as { transform: { translateY: number }[] }).transform[0].translateY;
        expect(translateY()).toBe(160);
        // Not if that would push the progress off the bottom: only as far as there's room.
        await fireEvent(group, "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 760 } } });
        expect(translateY()).toBe(44);
    });
});
