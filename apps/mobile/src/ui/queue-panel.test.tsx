jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("../playback/covers", () => ({ ...jest.requireActual("../playback/covers"), useCover: () => null }));
// Icons as their names, so a test can find and press them.
jest.mock("@expo/vector-icons", () => {
    const { Text } = jest.requireActual("react-native");
    const React = jest.requireActual("react");
    return { MaterialIcons: ({ name }: { name: string }) => React.createElement(Text, null, `icon:${name}`) };
});
const mockDrag = jest.fn();
/** The reorderable list's props, to call its reorder and drag callbacks the way the library does. */
const mockList = { props: null as null | Record<string, unknown> };
jest.mock("react-native-reorderable-list", () => {
    const React = jest.requireActual("react");
    const { FlatList } = jest.requireActual("react-native");
    return {
        __esModule: true,
        default: (props: Record<string, unknown>) => {
            mockList.props = props;
            return React.createElement(FlatList, { data: props.data, keyExtractor: props.keyExtractor, renderItem: props.renderItem });
        },
        useReorderableDrag: () => mockDrag,
    };
});

import type { Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { GestureHandlerRootView, State } from "react-native-gesture-handler";
import { fireGestureHandler } from "react-native-gesture-handler/jest-utils";
import { fakePlayer } from "../../test/fake-player";
import { gestures, recordGestures } from "../../test/gestures";
import { QueuePanel } from "./QueuePanel";

const song = (id: string): Track => ({ id, title: `Song ${id}`, artist: "Band", sourceId: "s", uri: `${id}.m4a` });
const [a, b, c, d, e, f] = ["a", "b", "c", "d", "e", "f"].map(song);
const source = { kind: "playlist", id: "p", name: "Mix" } as const;

/** A shared value the test can read (the panel's height fraction). */
function sharedValue(initial: number) {
    let value = initial;
    return { get: () => value, set: (next: number) => void (value = next), get value() { return value; } };
}

type Item = { kind: string; key: string; title?: string; entryId?: string; index?: number; offset?: number; track?: Track };
const items = () => mockList.props!.data as Item[];
const indexOf = (key: string) => items().findIndex(item => item.key === key || item.track?.id === key);
const call = (name: string, ...args: unknown[]) => act(async () => (mockList.props![name] as (...a: unknown[]) => void)(...args));
const bounds = () => (mockList.props!.dragBounds as { get: () => unknown }).get();

let sheet: ReturnType<typeof sharedValue>;
let onOpen: jest.Mock;
let onClose: jest.Mock;

beforeEach(() => {
    jest.clearAllMocks();
    fakePlayer.reset();
    recordGestures();
    mockList.props = null;
    sheet = sharedValue(1);
    onOpen = jest.fn();
    onClose = jest.fn();
});
afterEach(() => jest.restoreAllMocks());

const show = (active = true) =>
    render(
        <GestureHandlerRootView>
            <QueuePanel sheet={sheet as never} height={800} topInset={24} active={active} onOpen={onOpen} onClose={onClose} />
        </GestureHandlerRootView>,
    );

/** b playing from Mix (a b c d), e and f queued. */
async function playing() {
    fakePlayer.queue.setMain([a, b, c, d], 1, source);
    fakePlayer.queue.enqueue(e);
    fakePlayer.queue.enqueue(f);
    await show();
}

describe("the header", () => {
    const pull = (translationY: number, velocityY = 0) =>
        act(async () =>
            fireGestureHandler(gestures.all("Pan")[0], [
                { state: State.BEGAN, translationY: 0 },
                { state: State.ACTIVE, translationY: 0 },
                { state: State.ACTIVE, translationY, velocityY },
                { state: State.END, translationY, velocityY },
            ]),
        );

    it("closes from its button", async () => {
        await show(false);
        expect(screen.getByText("Queue")).toBeOnTheScreen();
        await fireEvent.press(screen.getByText("icon:keyboard-arrow-down"));
        expect(onClose).toHaveBeenCalled();
    });

    it("follows a pull down, closing past the mark", async () => {
        await show(false);
        await pull(200);
        expect(sheet.get()).toBe(0.75);
        expect(onClose).toHaveBeenCalledTimes(1);
        await pull(100);
        expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it("closes on a flick down, and stays open when pushed up", async () => {
        await show(false);
        await pull(40, 900);
        expect(onClose).toHaveBeenCalledTimes(1);
        await pull(-300);
        expect(sheet.get()).toBe(1);
        expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it("doesn't build the list until the queue is first opened", async () => {
        await show(false);
        expect(mockList.props).toBeNull();
    });
});

describe("the list", () => {
    it("shows the song playing, the queued songs, then the rest of the source round to its start", async () => {
        await playing();
        expect(items().map(item => (item.kind === "header" ? `# ${item.title}` : item.track!.id))).toEqual([
            "# Now playing",
            "b",
            "# Queued",
            "e",
            "f",
            "# Next from Mix",
            "c",
            "d",
            "a",
        ]);
        expect(screen.getByText("Clear")).toBeOnTheScreen();
    });

    it("leaves out empty sections, and says Next without a source", async () => {
        fakePlayer.queue.setMain([a, b], 0, null);
        await show();
        expect(items().map(item => item.title ?? item.track!.id)).toEqual(["Now playing", "a", "Next", "b"]);
    });

    it("keys rows by song, telling copies apart", async () => {
        fakePlayer.queue.setMain([a, b, a, a], 1, source);
        await show();
        const keys = items().map(item => item.key);
        expect(new Set(keys).size).toBe(keys.length);
    });

    it("follows changes to the queue", async () => {
        await playing();
        fakePlayer.queue.removeFromPriority(fakePlayer.queue.getPriorityEntries()[0].entryId);
        await act(async () => fakePlayer.set({ queueVersion: 1 }));
        expect(items().filter(item => item.kind === "queued").map(item => item.track!.id)).toEqual(["f"]);
    });

    it("plays or pauses the song playing, plays a queued song, and jumps to a song of the source", async () => {
        await playing();
        await fireEvent.press(screen.getByText("Song b"));
        expect(fakePlayer.toggle).toHaveBeenCalled();
        await fireEvent.press(screen.getByText("Song f"));
        expect(fakePlayer.playQueued).toHaveBeenCalledWith(items()[indexOf("f")].entryId);
        await fireEvent.press(screen.getByText("Song a"));
        expect(fakePlayer.select).toHaveBeenCalledWith(0);
    });

    it("clears the queued songs", async () => {
        await playing();
        const entries = fakePlayer.queue.getPriorityEntries().map(entry => entry.entryId);
        await fireEvent.press(screen.getByText("Clear"));
        expect(fakePlayer.removeQueued.mock.calls.map(([id]) => id)).toEqual(entries);
    });

    it("starts a drag from a row's handle", async () => {
        await playing();
        await fireEvent(screen.getAllByText("icon:drag-handle", { includeHiddenElements: true })[0], "pressIn");
        expect(mockDrag).toHaveBeenCalled();
    });
});

describe("reordering", () => {
    it("moves a queued song among the queued songs", async () => {
        await playing();
        await call("onReorder", { from: indexOf("f"), to: indexOf("e") });
        expect(fakePlayer.moveQueued).toHaveBeenCalledWith(items()[indexOf("f")].entryId, 0);
    });

    it("moves a song of the source among the upcoming songs", async () => {
        await playing();
        await call("onReorder", { from: indexOf("c"), to: indexOf("a") });
        expect(fakePlayer.moveUpcoming).toHaveBeenCalledWith(0, 2);
    });

    it("queues a song of the source dragged up into the queued songs", async () => {
        await playing();
        // a (index 0 of the source) dropped where f is: second among the queued songs.
        await call("onReorder", { from: indexOf("a"), to: indexOf("f") });
        expect(fakePlayer.queueUpcoming).toHaveBeenCalledWith(0, 1);
    });

    it("queues a song dragged above Next from when nothing is queued", async () => {
        fakePlayer.queue.setMain([a, b, c], 0, source);
        await show();
        await call("onReorder", { from: indexOf("c"), to: indexOf("h-next") });
        expect(fakePlayer.queueUpcoming).toHaveBeenCalledWith(2, 0);
    });

    it("ignores headers and the song playing", async () => {
        await playing();
        await call("onReorder", { from: indexOf("h-queued"), to: 0 });
        await call("onReorder", { from: indexOf("now"), to: 3 });
        expect(fakePlayer.moveQueued).not.toHaveBeenCalled();
        expect(fakePlayer.moveUpcoming).not.toHaveBeenCalled();
        expect(fakePlayer.queueUpcoming).not.toHaveBeenCalled();
    });

    it("keeps a queued song's drag within the queued songs", async () => {
        await playing();
        await call("onDragStart", { index: indexOf("e") });
        expect(bounds()).toEqual({ min: indexOf("e"), max: indexOf("f") });
    });

    it("lets a song of the source go up into the queued songs", async () => {
        await playing();
        await call("onDragStart", { index: indexOf("d") });
        expect(bounds()).toEqual({ min: indexOf("e"), max: indexOf("a") });
    });

    it("lets a song of the source go up to Next from when nothing is queued", async () => {
        fakePlayer.queue.setMain([a, b, c], 0, source);
        await show();
        await call("onDragStart", { index: indexOf("c") });
        expect(bounds()).toEqual({ min: indexOf("h-next"), max: indexOf("c") });
    });

    it("keeps anything else where it is", async () => {
        await playing();
        await call("onDragStart", { index: 0 });
        expect(bounds()).toEqual({ min: 0, max: 0 });
    });
});

describe("pulling the list down to close", () => {
    type Handlers = { onChange: (e: object) => void; onTouchesUp: (e: object) => void; onTouchesCancelled: (e: object) => void };
    const pan = () => (mockList.props!.panGesture as { handlers: Handlers }).handlers;
    const change = (translationY: number, changeY = 1, velocityY = 0) => act(async () => pan().onChange({ translationY, changeY, velocityY }));

    it("follows a pull from the top, closing when let go past the mark", async () => {
        await playing();
        await change(10, 5);
        await change(210, 5, 100);
        // Pulled 200 of 800 from where the pull began.
        expect(sheet.get()).toBe(0.75);
        await act(async () => pan().onTouchesUp({}));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("springs back open from a short pull, and closes on a flick", async () => {
        await playing();
        await change(10, 5);
        await change(60, 5);
        await act(async () => pan().onTouchesUp({}));
        expect(onOpen).toHaveBeenCalledTimes(1);
        await change(10, 5);
        await change(30, 5, 900);
        await act(async () => pan().onTouchesCancelled({}));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("doesn't start for a tiny or upward move, nor while reordering", async () => {
        await playing();
        await change(5, 5);
        await change(20, -5);
        await call("onDragStart", { index: indexOf("e") });
        await change(300, 5);
        await change(500, 5);
        expect(sheet.get()).toBe(1);
        await act(async () => pan().onTouchesUp({}));
        await act(async () => pan().onTouchesCancelled({}));
        expect(onClose).not.toHaveBeenCalled();
        expect(onOpen).not.toHaveBeenCalled();
        // Done reordering: pulls work again.
        await call("onDragEnd");
        await change(10, 5);
        await change(400, 5);
        expect(sheet.get()).toBeLessThan(1);
    });
});
