jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("../playback/covers", () => ({ ...jest.requireActual("../playback/covers"), useCover: () => null }));
jest.mock("../offline/downloads", () => {
    const { create } = jest.requireActual("zustand");
    return { useOffline: create(() => ({ kept: new Set() })) };
});
const mockPlayable = { ids: null as Set<string> | null };
jest.mock("./useCanPlay", () => ({ useCanPlay: () => (id: string) => mockPlayable.ids === null || mockPlayable.ids.has(id) }));

import type { Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { useRef } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { GestureHandlerRootView, State } from "react-native-gesture-handler";
import { fireGestureHandler } from "react-native-gesture-handler/jest-utils";
import { fakePlayer } from "../../test/fake-player";
import { gestures, recordGestures } from "../../test/gestures";
import { byProps } from "../../test/queries";
import { useOffline } from "../offline/downloads";
import { useFastScroll } from "./FastScroll";
import { SongList } from "./SongList";

const song = (id: string): Track => ({ id, title: `Song ${id}`, artist: "Band", sourceId: "s", uri: `${id}.m4a` });
const songs = ["a", "b", "c"].map(song);
const source = { kind: "library", name: "Band" } as const;

beforeEach(() => {
    jest.clearAllMocks();
    fakePlayer.reset();
    recordGestures();
    mockPlayable.ids = null;
    (useOffline as unknown as { setState: (s: object) => void }).setState({ kept: new Set() });
});
afterEach(() => jest.restoreAllMocks());

describe("SongList", () => {
    const show = (tracks = songs) =>
        render(
            <GestureHandlerRootView>
                <SongList tracks={tracks} source={source} header={<Text>Band page</Text>} />
            </GestureHandlerRootView>,
        );

    it("lists the songs under the header with how many there are", async () => {
        await show();
        expect(screen.getByText("Band page")).toBeOnTheScreen();
        expect(screen.getByText("3 songs")).toBeOnTheScreen();
        expect(screen.getByText("Song c")).toBeOnTheScreen();
    });

    it("plays from a tapped song, or from the start", async () => {
        await show();
        await fireEvent.press(screen.getByText("Song b"));
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(source, songs, 1);
        await fireEvent.press(screen.getByText("Play"));
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(source, songs, 0);
    });

    it("shuffles the songs", async () => {
        await show();
        await fireEvent.press(screen.getByText("Shuffle"));
        expect(fakePlayer.playShuffled).toHaveBeenCalledWith(source, songs);
    });

    it("plays only songs that can play now, dimming the others", async () => {
        mockPlayable.ids = new Set(["a", "c"]);
        await show();
        await fireEvent.press(screen.getByText("Song c"));
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(source, [songs[0], songs[2]], 1);
        // A song that can't play starts the playable ones from the top.
        await fireEvent.press(screen.getByText("Song b"));
        expect(fakePlayer.playSource).toHaveBeenLastCalledWith(source, [songs[0], songs[2]], 0);
    });

    it("plays nothing when nothing can play", async () => {
        mockPlayable.ids = new Set();
        await show();
        await fireEvent.press(screen.getByText("Play"));
        await fireEvent.press(screen.getByText("Shuffle"));
        expect(fakePlayer.playSource).not.toHaveBeenCalled();
        expect(fakePlayer.playShuffled).not.toHaveBeenCalled();
    });

    it("marks the song playing and songs kept on the phone", async () => {
        (useOffline as unknown as { setState: (s: object) => void }).setState({ kept: new Set(["c"]) });
        await show();
        expect(screen.getByText("⤓ Band")).toBeOnTheScreen();
        await act(async () => fakePlayer.set({ track: songs[1] }));
        const color = (text: string) => (StyleSheet.flatten(screen.getByText(text).props.style) as { color: string }).color;
        expect(color("Song b")).not.toBe(color("Song a"));
    });

    it("can't play an empty list", async () => {
        await show([]);
        expect(screen.getByText("0 songs")).toBeOnTheScreen();
        await fireEvent.press(screen.getByText("Play"));
        expect(fakePlayer.playSource).not.toHaveBeenCalled();
    });
});

describe("useFastScroll", () => {
    const list = { scrollToOffset: jest.fn() };
    function Harness() {
        const ref = useRef(list);
        const fast = useFastScroll(ref);
        return (
            <View style={{ flex: 1 }}>
                <FlatList testID="list" data={[]} renderItem={() => null} {...fast.listProps} />
                {fast.overlay}
            </View>
        );
    }
    const show = () =>
        render(
            <GestureHandlerRootView>
                <Harness />
            </GestureHandlerRootView>,
        );
    const listView = () => screen.getByTestId("list");
    const layout = (height: number) => fireEvent(listView(), "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 400, height } } });
    const contentSize = (height: number) => fireEvent(listView(), "contentSizeChange", 400, height);
    const scroll = (y: number, content = 2000, viewport = 600) =>
        fireEvent.scroll(listView(), { nativeEvent: { contentOffset: { x: 0, y }, contentSize: { width: 400, height: content }, layoutMeasurement: { width: 400, height: viewport } } });
    const handle = () => screen.queryByLabelText("Scroll quickly");
    const drag = (...ys: number[]) =>
        act(async () =>
            fireGestureHandler(gestures.latest("Pan"), [
                { state: State.BEGAN, translationY: 0 },
                // The first ACTIVE event starts the gesture; updates come after it.
                { state: State.ACTIVE, translationY: 0 },
                ...ys.map(translationY => ({ state: State.ACTIVE, translationY })),
                { state: State.END, translationY: ys.at(-1) },
            ]),
        );

    beforeEach(() => list.scrollToOffset.mockClear());

    it("has no handle for a list under three screens long", async () => {
        await show();
        expect(handle()).toBeNull();
        await layout(600);
        await contentSize(1800);
        expect(handle()).toBeNull();
        await contentSize(1801);
        expect(handle()).not.toBeNull();
        // The list's own scroll bar is hidden: the handle replaces it.
        expect(listView().props.showsVerticalScrollIndicator).toBe(false);
    });

    it("needs the list's height first", async () => {
        await show();
        await contentSize(5000);
        expect(handle()).toBeNull();
        await layout(600);
        expect(handle()).not.toBeNull();
    });

    it("lets touches through while hidden", async () => {
        await show();
        await layout(600);
        await contentSize(2000);
        expect(handle()!.props.pointerEvents).toBe("none");
    });

    it("scrolls the list as far down as the handle is dragged", async () => {
        await show();
        await layout(600);
        await contentSize(2000);
        // The handle travels 600 - 72 = 528 points over the 1400 the list scrolls.
        await drag(264);
        expect(list.scrollToOffset).toHaveBeenLastCalledWith({ offset: 700, animated: false });
        await drag(9999);
        expect(list.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1400, animated: false });
    });

    it("starts a drag from where scrolling left the handle", async () => {
        await show();
        await layout(600);
        await contentSize(2000);
        await scroll(1400);
        await drag(-264);
        expect(list.scrollToOffset).toHaveBeenLastCalledWith({ offset: 700, animated: false });
        await scroll(0);
        await drag(-50);
        expect(list.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
    });

    // fireGestureHandler always finishes a gesture; holding one calls its callbacks directly.
    type PanHandlers = { onBegin: (e: object) => void; onUpdate: (e: object) => void; onFinalize: (e: object) => void };
    const held = () => (gestures.latest("Pan") as unknown as { handlers: PanHandlers }).handlers;

    it("highlights the handle while it's held", async () => {
        await show();
        await layout(600);
        await contentSize(2000);
        const thumbStyle = () => StyleSheet.flatten((handle()!.children[0] as unknown as { props: { style: unknown } }).props.style as never) as { width: number };
        const idle = thumbStyle();
        await act(async () => held().onBegin({}));
        expect(thumbStyle().width).toBeGreaterThan(idle.width);
        expect(handle()!.props.pointerEvents).toBe("auto");
        await act(async () => held().onFinalize({}));
        expect(thumbStyle()).toEqual(idle);
    });

    it("doesn't move with the list while being dragged", async () => {
        await show();
        await layout(600);
        await contentSize(2000);
        await act(async () => held().onBegin({}));
        await act(async () => held().onUpdate({ translationY: 264 }));
        // The list reports scrolling back to the top meanwhile: the handle stays under the finger.
        await scroll(0);
        await act(async () => held().onUpdate({ translationY: 264 }));
        await act(async () => held().onFinalize({}));
        expect(list.scrollToOffset).toHaveBeenLastCalledWith({ offset: 700, animated: false });
        // And a new drag starts from there.
        await act(async () => held().onBegin({}));
        await act(async () => held().onUpdate({ translationY: 0 }));
        expect(list.scrollToOffset).toHaveBeenLastCalledWith({ offset: 700, animated: false });
    });

    it("isn't shown by scrolling a short list", async () => {
        await show();
        await layout(600);
        await contentSize(900);
        await scroll(100, 900, 600);
        expect(handle()).toBeNull();
    });
});
