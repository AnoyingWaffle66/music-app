import { act, fireEvent, render, screen } from "@testing-library/react-native";
import type { Track } from "@music/shared-types";
import { fakePlayer } from "../../test/fake-player";
import { allByProps, byProps } from "../../test/queries";

jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
const mockCover = { uri: null as string | null, calls: [] as unknown[][] };
jest.mock("../playback/covers", () => ({
    ...jest.requireActual("../playback/covers"),
    useCover: (...args: unknown[]) => {
        mockCover.calls.push(args);
        return mockCover.uri;
    },
}));
const mockConnect = jest.fn(async () => {});
jest.mock("../server/session", () => {
    const { create } = jest.requireActual("zustand");
    return { useSession: create(() => ({ status: { kind: "online" } })), connectServer: () => mockConnect() };
});
const mockDrag = jest.fn();
jest.mock("react-native-reorderable-list", () => ({ useReorderableDrag: () => mockDrag }));
jest.mock("expo-router", () => ({ router: { push: jest.fn() } }));

import { GestureHandlerRootView } from "react-native-gesture-handler";
import { router } from "expo-router";
import { useSession } from "../server/session";
import { ConnectionBanner } from "./ConnectionBanner";
import { Cover } from "./Cover";
import { DurationDiff } from "./DurationDiff";
import { EditRow } from "./EditRow";
import { Marquee } from "./Marquee";
import { MiniPlayer } from "./MiniPlayer";
import { Prompt } from "./Prompt";
import { closePrompt, promptText, usePrompt } from "./prompt-store";
import { SearchField } from "./SearchField";
import { SeekBar } from "./SeekBar";
import { SleepTimerButton } from "./SleepTimer";

const song = (id: string, change: Partial<Track> = {}): Track => ({ id, title: `Title ${id}`, sourceId: "s", uri: `${id}.m4a`, ...change });
const setSession = (status: unknown) => (useSession as unknown as { setState: (s: unknown) => void }).setState({ status });

beforeEach(() => {
    fakePlayer.reset();
    mockCover.uri = null;
    mockCover.calls = [];
    mockConnect.mockClear();
    (router.push as jest.Mock).mockClear();
    setSession({ kind: "online" });
});
afterEach(() => jest.useRealTimers());

describe("ConnectionBanner", () => {
    it("shows while connecting or offline, and retries on a tap", async () => {
        await render(<ConnectionBanner />);
        expect(screen.toJSON()).toBeNull();
        await act(async () => setSession({ kind: "connecting", step: "Pairing this phone…" }));
        expect(screen.getByText("Pairing this phone…")).toBeOnTheScreen();
        await act(async () => setSession({ kind: "offline", message: "No route." }));
        await fireEvent.press(screen.getByText("Offline — No route. Tap to retry."));
        expect(mockConnect).toHaveBeenCalled();
        await act(async () => setSession({ kind: "none" }));
        expect(screen.toJSON()).toBeNull();
    });
});

describe("Cover", () => {
    it("shows the cover, or a note without one, at the size asked", async () => {
        const { rerender } = await render(<Cover trackId="a" size={42} />);
        expect(mockCover.calls.at(-1)).toEqual(["a", "small"]);
        expect(allByProps({ contentFit: "cover" })).toHaveLength(0);
        mockCover.uri = "file:///cover.jpg";
        await rerender(<Cover trackId="a" size={300} />);
        expect(mockCover.calls.at(-1)).toEqual(["a", "full"]);
        expect(byProps({ contentFit: "cover" }).props.source).toEqual([{ uri: "file:///cover.jpg" }]);
    });
});

describe("DurationDiff", () => {
    it("shows how far a length is from the song's", async () => {
        const label = async (expected: number | null, actual: number | null) => {
            const { toJSON, unmount } = await render(<DurationDiff expected={expected} actual={actual} />);
            const json = toJSON() as { children: string[] } | null;
            await unmount();
            return json?.children.join("") ?? null;
        };
        expect(await label(null, 10)).toBeNull();
        expect(await label(10, null)).toBeNull();
        expect(await label(200, 200.2)).toBe("exact");
        expect(await label(200, 212)).toBe("+12s");
        expect(await label(200, 195)).toBe("−5s");
        expect(await label(100, 230)).toBe("+2:10");
    });
});

describe("EditRow", () => {
    it("shows the song, removes it, and starts a drag from the handle", async () => {
        const onRemove = jest.fn();
        const { rerender } = await render(<EditRow track={song("a", { artist: "Artist", album: "Album" })} onRemove={onRemove} />);
        expect(screen.getByText("Artist · Album")).toBeOnTheScreen();
        const buttons = allByProps({ hitSlop: 10 });
        await fireEvent.press(buttons[0]);
        expect(onRemove).toHaveBeenCalled();
        await fireEvent(byProps({ hitSlop: 12 }), "pressIn");
        expect(mockDrag).toHaveBeenCalled();
        await rerender(<EditRow track={song("b")} onRemove={onRemove} />);
        expect(screen.getAllByText("Unknown artist")[0]).toBeOnTheScreen();
    });
});

describe("SearchField", () => {
    it("clears the search with its button, shown only with text", async () => {
        const onChangeText = jest.fn();
        const { rerender } = await render(<SearchField value="" onChangeText={onChangeText} placeholder="Search" />);
        expect(screen.queryByLabelText("Clear the search")).toBeNull();
        await fireEvent.changeText(screen.getByPlaceholderText("Search"), "abc");
        expect(onChangeText).toHaveBeenCalledWith("abc");
        await rerender(<SearchField value="abc" onChangeText={onChangeText} placeholder="Search" />);
        await fireEvent.press(screen.getByLabelText("Clear the search"));
        expect(onChangeText).toHaveBeenLastCalledWith("");
    });
});

describe("Prompt", () => {
    it("asks for text and hands it over trimmed", async () => {
        const onSubmit = jest.fn();
        await render(<Prompt />);
        await act(async () => promptText("Rename playlist", "Name", "Old", onSubmit, { confirm: "Rename" }));
        expect(screen.getByText("Rename playlist")).toBeOnTheScreen();
        const input = screen.getByPlaceholderText("Name");
        expect(input.props.value).toBe("Old");
        expect(input.props.autoCapitalize).toBe("sentences");
        await fireEvent.changeText(input, "  New  ");
        await fireEvent.press(screen.getByText("Rename"));
        expect(onSubmit).toHaveBeenCalledWith("New");
        expect(usePrompt.getState().onSubmit).toBeNull();
    });

    it("ignores empty text, submits from the keyboard, and cancels", async () => {
        const onSubmit = jest.fn();
        await render(<Prompt />);
        await act(async () => promptText("Link", "YouTube link", "", onSubmit, { keyboard: "url" }));
        const input = screen.getByPlaceholderText("YouTube link");
        expect(input.props.keyboardType).toBe("url");
        expect(input.props.autoCorrect).toBe(false);
        await fireEvent.press(screen.getByText("Save"));
        expect(onSubmit).not.toHaveBeenCalled();
        await fireEvent.changeText(input, "https://youtu.be/x");
        await fireEvent(input, "submitEditing");
        expect(onSubmit).toHaveBeenCalledWith("https://youtu.be/x");

        await act(async () => promptText("Again", "Label", "x", onSubmit));
        await fireEvent.press(screen.getByText("Cancel"));
        expect(usePrompt.getState().onSubmit).toBeNull();
        expect(onSubmit).toHaveBeenCalledTimes(1);
        closePrompt();
    });
});

describe("SleepTimerButton", () => {
    it("sets a timer from the sheet and shows the time left", async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        await render(<SleepTimerButton />);
        await fireEvent.press(screen.getByLabelText("Sleep timer"));
        expect(screen.getByText("In 5 minutes")).toBeOnTheScreen();
        expect(screen.getByText("In 1 hour")).toBeOnTheScreen();
        expect(screen.getByText("In 1.5 hours")).toBeOnTheScreen();
        expect(screen.queryByText("Turn off the timer")).toBeNull();
        await fireEvent.press(screen.getByText("In 15 minutes"));
        expect(fakePlayer.setSleep).toHaveBeenCalledWith({ kind: "at", endsAt: 1_000_000 + 15 * 60_000 });
        expect(screen.getByText("15:00")).toBeOnTheScreen();
        await act(async () => jest.advanceTimersByTime(61_000));
        expect(screen.getByText("13:59")).toBeOnTheScreen();
    });

    it("pauses at the end of the song, and turns off", async () => {
        await render(<SleepTimerButton />);
        await fireEvent.press(screen.getByLabelText("Sleep timer"));
        await fireEvent.press(screen.getByText("At the end of this song"));
        expect(screen.getByText("End of song")).toBeOnTheScreen();
        await fireEvent.press(screen.getByLabelText("Sleep timer"));
        await fireEvent.press(screen.getByText("Turn off the timer"));
        expect(fakePlayer.getSnapshot().sleep).toEqual({ kind: "off" });
        expect(screen.queryByText("End of song")).toBeNull();
    });

    it("shows zero once the time is up", async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fakePlayer.set({ sleep: { kind: "at", endsAt: 999_000 } });
        await render(<SleepTimerButton />);
        expect(screen.getByText("0:00")).toBeOnTheScreen();
    });
});

describe("SeekBar", () => {
    const layout = (width: number) => ({ nativeEvent: { layout: { width, height: 28, x: 0, y: 0 } } });
    const at = (x: number) => ({ nativeEvent: { locationX: x } });

    it("shows the position and length, and seeks where it's dragged to", async () => {
        fakePlayer.set({ track: song("a"), position: 65, duration: 200 });
        await render(<SeekBar />);
        expect(screen.getByText("1:05")).toBeOnTheScreen();
        expect(screen.getByText("3:20")).toBeOnTheScreen();
        const hit = byProps({ onStartShouldSetResponder: Function });
        await fireEvent(hit, "layout", layout(100));
        expect(hit.props.onStartShouldSetResponder()).toBe(true);
        expect(hit.props.onMoveShouldSetResponder()).toBe(true);
        expect(hit.props.onResponderTerminationRequest()).toBe(false);
        await fireEvent(hit, "responderGrant", at(25));
        expect(screen.getByText("0:50")).toBeOnTheScreen();
        await fireEvent(hit, "responderMove", at(150));
        // Dragged past the end: at the end.
        expect(screen.getAllByText("3:20")).toHaveLength(2);
        await fireEvent(hit, "responderRelease", at(-10));
        expect(fakePlayer.seek).toHaveBeenCalledWith(0);
        expect(screen.getByText("1:05")).toBeOnTheScreen();
    });

    it("doesn't seek without a song, and lets go when interrupted", async () => {
        await render(<SeekBar />);
        const hit = byProps({ onStartShouldSetResponder: Function });
        await fireEvent(hit, "layout", layout(0));
        await fireEvent(hit, "responderGrant", at(0.5));
        await fireEvent(hit, "responderTerminate");
        await fireEvent(hit, "responderRelease", at(0.5));
        expect(fakePlayer.seek).not.toHaveBeenCalled();
    });
});

describe("Marquee", () => {
    const layout = (width: number) => ({ nativeEvent: { layout: { width, height: 20, x: 0, y: 0 } } });

    it("shows one copy when the text fits, and scrolls a second along when it doesn't", async () => {
        jest.useFakeTimers();
        await render(<Marquee text="A long song title" />);
        // The pressable box: the first element told its size.
        const box = () => allByProps({ onLayout: Function })[0];
        // RNTL fires no events inside a disabled pressable (it is until the text overflows): call the handler.
        const textLayout = async (width: number) => act(async () => screen.getAllByText("A long song title")[0].props.onLayout(layout(width)));
        await act(async () => box().props.onLayout(layout(200)));
        await textLayout(100);
        expect(screen.getAllByText("A long song title")).toHaveLength(1);
        expect(box().props.accessibilityState).toMatchObject({ disabled: true });

        await textLayout(300);
        // The second copy is hidden from screen readers.
        expect(screen.getAllByText("A long song title")).toHaveLength(1);
        expect(screen.getAllByText("A long song title", { includeHiddenElements: true })).toHaveLength(2);
        expect(box().props.accessibilityState).toMatchObject({ disabled: false });
        // Passes run after pauses; a few, then it rests until tapped.
        await act(async () => jest.advanceTimersByTime(60_000));
        await fireEvent.press(box());
        await act(async () => jest.advanceTimersByTime(2_000));
    });
});

describe("MiniPlayer", () => {
    it("shows nothing without a song", async () => {
        await render(<MiniPlayer />);
        expect(screen.toJSON()).toBeNull();
    });

    it("shows the song, plays and pauses, skips, and opens the player", async () => {
        fakePlayer.set({ track: song("a", { artist: "Artist" }), playing: false });
        await render(<MiniPlayer />, { wrapper: GestureHandlerRootView });
        const swipe = allByProps({ onLayout: Function })[0];
        await fireEvent(swipe, "layout", { nativeEvent: { layout: { width: 300.4, height: 50, x: 0, y: 0 } } });
        // The carousel shows the song (and stands ready either side).
        expect(screen.getAllByText("Title a")[0]).toBeOnTheScreen();
        expect(screen.getAllByText("Artist")[0]).toBeOnTheScreen();

        const buttons = allByProps({ hitSlop: 10 });
        await fireEvent.press(buttons[0]);
        expect(fakePlayer.toggle).toHaveBeenCalled();
        await fireEvent.press(buttons[1]);
        expect(fakePlayer.next).toHaveBeenCalled();
        await fireEvent.press(screen.getAllByText("Title a")[0]);
        expect((router.push as jest.Mock)).toHaveBeenCalledWith("/player");
    });

    it("shows a spinner while loading, and 'Unknown artist' without one", async () => {
        fakePlayer.set({ track: song("a"), loading: true });
        await render(<MiniPlayer />, { wrapper: GestureHandlerRootView });
        await fireEvent(allByProps({ onLayout: Function })[0], "layout", {
            nativeEvent: { layout: { width: 300, height: 50, x: 0, y: 0 } },
        });
        expect(screen.getAllByText("Unknown artist")[0]).toBeOnTheScreen();
        expect(allByProps({ hitSlop: 10 })).toHaveLength(1);
    });
});
