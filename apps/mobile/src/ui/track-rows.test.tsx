jest.mock("../playback/controller", () => ({ player: require("../../test/fake-player").fakePlayer }));
jest.mock("../playback/covers", () => ({ ...jest.requireActual("../playback/covers"), useCover: () => null }));
jest.mock("../library/collections-store", () => {
    const { create } = jest.requireActual("zustand");
    return {
        useCollections: create(() => ({ playlists: [], likedIds: new Set() })),
        addToPlaylist: jest.fn(async () => {}),
        createPlaylist: jest.fn(async (name: string) => ({ id: "new", name })),
        removeFromPlaylist: jest.fn(async () => {}),
        setLiked: jest.fn(async () => {}),
    };
});
// The name helpers only (browse.ts also reads the library).
jest.mock("../library/browse", () => jest.requireActual("@music/library"));
jest.mock("../library/deleted-songs", () => ({ SERVER_TRASH_DAYS: 30, deleteSong: jest.fn(async () => {}) }));
jest.mock("../library/folder", () => {
    const { create } = jest.requireActual("zustand");
    return { useFolder: create(() => ({ paths: new Map() })) };
});
jest.mock("../offline/downloads", () => ({ toggleKeepSong: jest.fn() }));
jest.mock("../online/download-store", () => ({
    YOUTUBE_LINK: /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com\/(watch\?|shorts\/)|youtu\.be\/)\S+$/i,
    redownload: jest.fn(async () => {}),
}));
jest.mock("./toast-store", () => ({ notify: jest.fn() }));
jest.mock("expo-router", () => ({ router: { push: jest.fn() } }));
// Icons as their names, so a test can tell which one shows.
jest.mock("@expo/vector-icons", () => {
    const { Text } = jest.requireActual("react-native");
    return { MaterialIcons: ({ name }: { name: string }) => <Text>{`icon:${name}`}</Text> };
});
jest.mock("expo-haptics", () => ({ impactAsync: jest.fn(async () => {}), ImpactFeedbackStyle: { Light: "light" } }));

import type { Track } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Alert, Text } from "react-native";
import { GestureHandlerRootView, State } from "react-native-gesture-handler";
import { fireGestureHandler } from "react-native-gesture-handler/jest-utils";
import { fakePlayer } from "../../test/fake-player";
import { gestures, recordGestures } from "../../test/gestures";
import { byProps } from "../../test/queries";
import { addToPlaylist, createPlaylist, removeFromPlaylist, setLiked, useCollections } from "../library/collections-store";
import { deleteSong } from "../library/deleted-songs";
import { useFolder } from "../library/folder";
import { toggleKeepSong } from "../offline/downloads";
import { redownload } from "../online/download-store";
import { updateSettings } from "../settings";
import { SwipeRow } from "./gestures/SwipeRow";
import { usePrompt } from "./prompt-store";
import { notify } from "./toast-store";
import { useTrackSheet } from "./track-sheet";
import { ListTrackRow, TrackRow } from "./TrackRow";
import { TrackSheet } from "./TrackSheet";

const song = (change: Partial<Track> = {}): Track => ({
    id: "t1",
    title: "Song",
    artist: "Band, Friend",
    album: "Album",
    duration: 185,
    sourceId: "s",
    uri: "t1.m4a",
    ...change,
});
const setStore = (store: unknown, state: object) => (store as { setState: (s: object) => void }).setState(state);
const wrap = (node: React.ReactNode) => <GestureHandlerRootView>{node}</GestureHandlerRootView>;

beforeEach(() => {
    jest.clearAllMocks();
    fakePlayer.reset();
    recordGestures();
    setStore(useTrackSheet, { track: null, context: {} });
    setStore(useCollections, { playlists: [], likedIds: new Set() });
    setStore(useFolder, { paths: new Map() });
    updateSettings({ server: null, peer: false, keptSongs: [] });
});
afterEach(() => jest.restoreAllMocks());

describe("TrackRow", () => {
    it("shows the song, its artist and album, and its length", async () => {
        await render(wrap(<TrackRow track={song()} onPress={jest.fn()} />));
        expect(screen.getByText("Song")).toBeOnTheScreen();
        expect(screen.getByText("Band, Friend · Album")).toBeOnTheScreen();
        expect(screen.getByText("3:05")).toBeOnTheScreen();
    });

    it("marks a song kept on the phone, and words an unknown artist", async () => {
        await render(wrap(<TrackRow track={song({ artist: undefined, album: undefined, duration: undefined })} onPress={jest.fn()} downloaded />));
        expect(screen.getByText("⤓ Unknown artist")).toBeOnTheScreen();
        expect(screen.queryByText(/:\d\d$/)).toBeNull();
    });

    it("plays on a tap and opens the song's actions on a long press or ⋮", async () => {
        const onPress = jest.fn();
        await render(wrap(<TrackRow track={song()} onPress={onPress} context={{ playlistId: "p", entryId: "e" }} />));
        await fireEvent.press(screen.getByText("Song"));
        expect(onPress).toHaveBeenCalled();
        await fireEvent(screen.getByText("Song"), "longPress");
        expect(useTrackSheet.getState()).toEqual({ track: song(), context: { playlistId: "p", entryId: "e" } });
        setStore(useTrackSheet, { track: null, context: {} });
        await fireEvent.press(byProps({ hitSlop: 12 }));
        expect(useTrackSheet.getState().track).toEqual(song());
    });

    it("shows something else at its end, and can't be swiped when asked", async () => {
        await render(wrap(<TrackRow track={song()} onPress={jest.fn()} swipe={false} trailing={<Text>handle</Text>} />));
        expect(screen.getByText("handle")).toBeOnTheScreen();
        expect(() => gestures.latest("Pan")).toThrow();
    });

    it("adds the song to the queue when swiped right", async () => {
        await render(wrap(<TrackRow track={song()} onPress={jest.fn()} />));
        await swipe(0, 60, 120);
        expect(fakePlayer.enqueue).toHaveBeenCalledWith(song());
    });
});

describe("ListTrackRow", () => {
    it("plays its index, and passes on its playlist entry", async () => {
        const onPressIndex = jest.fn();
        await render(wrap(<ListTrackRow track={song()} index={7} onPressIndex={onPressIndex} playlistId="p" entryId="e" />));
        await fireEvent.press(screen.getByText("Song"));
        expect(onPressIndex).toHaveBeenCalledWith(7);
        await fireEvent(screen.getByText("Song"), "longPress");
        expect(useTrackSheet.getState().context).toEqual({ playlistId: "p", entryId: "e" });
    });

    it("has no playlist context without both ids", async () => {
        await render(wrap(<ListTrackRow track={song()} index={0} onPressIndex={jest.fn()} playlistId="p" />));
        await fireEvent(screen.getByText("Song"), "longPress");
        expect(useTrackSheet.getState().context).toEqual({});
    });
});

/** A horizontal drag through `xs`, then letting go. */
function swipe(...xs: number[]) {
    return act(async () =>
        fireGestureHandler(gestures.latest("Pan"), [
            { state: State.BEGAN, translationX: 0 },
            ...xs.map(translationX => ({ state: State.ACTIVE, translationX })),
            { state: State.END, translationX: xs.at(-1) },
        ]),
    );
}

describe("SwipeRow", () => {
    const row = (props: { onQueue?: () => void; onRemove?: () => void } = {}) =>
        render(
            wrap(
                <SwipeRow height={64} onQueue={props.onQueue ?? jest.fn()} onRemove={props.onRemove}>
                    <Text>Row</Text>
                </SwipeRow>,
            ),
        );

    it("queues past 96 points right, with a tick as it arms", async () => {
        const onQueue = jest.fn();
        await row({ onQueue });
        await swipe(40, 95, 96, 130);
        expect(onQueue).toHaveBeenCalledTimes(1);
        expect(Haptics.impactAsync).toHaveBeenCalledTimes(1);
    });

    it("does nothing when let go short of the threshold, or after coming back", async () => {
        const onQueue = jest.fn();
        await row({ onQueue });
        await swipe(40, 90);
        await swipe(40, 120, 50);
        expect(onQueue).not.toHaveBeenCalled();
        // Armed, then disarmed: two ticks only for arming.
        expect(Haptics.impactAsync).toHaveBeenCalledTimes(1);
    });

    it("removes past 96 points left, where it can", async () => {
        const onRemove = jest.fn();
        const onQueue = jest.fn();
        await row({ onQueue, onRemove });
        expect(screen.getByText("icon:remove-circle-outline", { includeHiddenElements: true })).toBeTruthy();
        jest.useFakeTimers({ doNotFake: ["requestAnimationFrame", "queueMicrotask", "nextTick", "setImmediate"] });
        await swipe(-40, -100, -140);
        expect(onRemove).toHaveBeenCalledTimes(1);
        expect(onQueue).not.toHaveBeenCalled();
        expect(Haptics.impactAsync).toHaveBeenCalledTimes(1);
        // Still shown (the removal didn't happen): it comes back.
        await act(async () => jest.advanceTimersByTime(80));
        expect(screen.getByText("Row")).toBeOnTheScreen();
        jest.useRealTimers();
    });

    it("can't be removed without a way to remove it", async () => {
        const onQueue = jest.fn();
        await row({ onQueue });
        expect(screen.queryByText("icon:remove-circle-outline", { includeHiddenElements: true })).toBeNull();
        await swipe(-60, -200, -400);
        expect(onQueue).not.toHaveBeenCalled();
        expect(Haptics.impactAsync).not.toHaveBeenCalled();
    });
});

describe("TrackSheet", () => {
    const open = async (track: Track = song(), context = {}) => {
        await render(<TrackSheet />);
        await act(async () => setStore(useTrackSheet, { track, context }));
    };
    const press = (label: string) => fireEvent.press(screen.getByText(label));
    const closed = () => useTrackSheet.getState().track === null;

    it("is closed until a song is long-pressed", async () => {
        await render(<TrackSheet />);
        expect(screen.queryByText("Play next")).toBeNull();
    });

    it("shows the song and words an unknown artist", async () => {
        await open(song({ artist: undefined, album: undefined }));
        expect(screen.getByText("Unknown artist")).toBeOnTheScreen();
        expect(screen.queryByText(/^Go to/)).toBeNull();
    });

    it("queues the song next or last", async () => {
        await open();
        await press("Play next");
        expect(fakePlayer.enqueueNext).toHaveBeenCalledWith(song());
        expect(closed()).toBe(true);
        await act(async () => setStore(useTrackSheet, { track: song(), context: {} }));
        await press("Add to queue");
        expect(fakePlayer.enqueue).toHaveBeenCalledWith(song());
    });

    it("likes and unlikes", async () => {
        await open();
        await press("Add to Liked Songs");
        expect(setLiked).toHaveBeenCalledWith("t1", true);
        setStore(useCollections, { likedIds: new Set(["t1"]) });
        await act(async () => setStore(useTrackSheet, { track: song(), context: {} }));
        await press("Remove from Liked Songs");
        expect(setLiked).toHaveBeenCalledWith("t1", false);
    });

    it("adds to a playlist picked from the list", async () => {
        setStore(useCollections, { playlists: [{ id: "p1", name: "Mix" }, { id: "p2", name: "Road" }] });
        await open();
        await press("Add to playlist…");
        expect(screen.queryByText("Play next")).toBeNull();
        await press("Road");
        expect(addToPlaylist).toHaveBeenCalledWith("p2", ["t1"]);
        expect(closed()).toBe(true);
        // Opened again, it starts from the actions.
        await act(async () => setStore(useTrackSheet, { track: song(), context: {} }));
        expect(screen.getByText("Play next")).toBeOnTheScreen();
    });

    it("adds to a new playlist, named in a prompt", async () => {
        await open();
        await press("Add to playlist…");
        await press("New playlist…");
        expect(closed()).toBe(true);
        expect(usePrompt.getState()).toMatchObject({ title: "New playlist", label: "Name" });
        await act(async () => usePrompt.getState().onSubmit!("Gym"));
        expect(createPlaylist).toHaveBeenCalledWith("Gym");
        expect(addToPlaylist).toHaveBeenCalledWith("new", ["t1"]);
    });

    it("adds nothing when the new playlist couldn't be made", async () => {
        (createPlaylist as jest.Mock).mockResolvedValueOnce(null);
        await open();
        await press("Add to playlist…");
        await press("New playlist…");
        await act(async () => usePrompt.getState().onSubmit!("Gym"));
        expect(addToPlaylist).not.toHaveBeenCalled();
    });

    it("keeps a song on the phone, or stops keeping it", async () => {
        await open();
        await press("Keep on this phone");
        expect(toggleKeepSong).toHaveBeenCalledWith("t1");
        updateSettings({ keptSongs: ["t1"] });
        await act(async () => setStore(useTrackSheet, { track: song(), context: {} }));
        expect(screen.getByText("Stop keeping on this phone")).toBeOnTheScreen();
    });

    it("has nothing to keep for a song in the music folder", async () => {
        setStore(useFolder, { paths: new Map([["t1", "/Music/song.m4a"]]) });
        await open();
        expect(screen.queryByText("Keep on this phone")).toBeNull();
    });

    it("removes the song from the playlist it was pressed in", async () => {
        await open(song(), { playlistId: "p", entryId: "e" });
        await press("Remove from this playlist");
        expect(removeFromPlaylist).toHaveBeenCalledWith("p", "e");
    });

    it("has no playlist removal outside a playlist", async () => {
        await open(song(), { playlistId: "p" });
        expect(screen.queryByText("Remove from this playlist")).toBeNull();
    });

    it("goes to the song's main artist and album", async () => {
        await open(song({ artist: "Band, Friend", album: " The Album " }));
        await press("Go to Band");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/artist/[key]", params: { key: "band" } });
        await act(async () => setStore(useTrackSheet, { track: song({ album: " The Album " }), context: {} }));
        await press("Go to  The Album ");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/album/[key]", params: { key: "the album" } });
    });

    it("goes to an artist with no name to split by its whole name", async () => {
        await open(song({ artist: " " }));
        await press("Go to  ");
        expect(router.push).toHaveBeenCalledWith({ pathname: "/artist/[key]", params: { key: "" } });
    });

    it("re-downloads from a YouTube link, refusing other links", async () => {
        await open();
        await press("Re-download from YouTube…");
        expect(closed()).toBe(true);
        expect(usePrompt.getState()).toMatchObject({ title: "Re-download “Song”", options: { confirm: "Re-download", keyboard: "url" } });
        await act(async () => usePrompt.getState().onSubmit!("https://example.com/v"));
        expect(notify).toHaveBeenCalledWith("That isn't a YouTube link.");
        expect(redownload).not.toHaveBeenCalled();
        await act(async () => usePrompt.getState().onSubmit!("https://youtu.be/abc"));
        expect(redownload).toHaveBeenCalledWith(song(), "https://youtu.be/abc");
    });

    describe("deleting", () => {
        const alert = () => jest.spyOn(Alert, "alert").mockImplementation(() => {});
        const pressDelete = async (spy: jest.SpyInstance) => {
            const buttons = spy.mock.calls[0][2] as { text: string; onPress?: () => void }[];
            await act(async () => buttons.find(b => b.text === "Delete")!.onPress!());
        };

        it("leaves asking to Android for a phone on its own", async () => {
            const spy = alert();
            await open();
            await press("Delete from library…");
            expect(spy).not.toHaveBeenCalled();
            expect(deleteSong).toHaveBeenCalledWith(song());
            expect(closed()).toBe(true);
        });

        it("leaves asking to Android for a song in the folder, even with other devices", async () => {
            updateSettings({ peer: true });
            setStore(useFolder, { paths: new Map([["t1", "/Music/song.m4a"]]) });
            const spy = alert();
            await open();
            await press("Delete from library…");
            expect(spy).not.toHaveBeenCalled();
            expect(deleteSong).toHaveBeenCalled();
        });

        it("asks first when other devices have the song", async () => {
            updateSettings({ peer: true });
            const spy = alert();
            await open();
            await press("Delete from library…");
            expect(spy.mock.calls[0][0]).toBe("Delete “Song”?");
            expect(spy.mock.calls[0][1]).toContain("other devices");
            expect(deleteSong).not.toHaveBeenCalled();
            await pressDelete(spy);
            expect(deleteSong).toHaveBeenCalledWith(song());
        });

        it("asks first for a server song, saying how long it's kept", async () => {
            updateSettings({ server: { host: "h" } as never });
            const spy = alert();
            await open();
            await press("Delete from library…");
            expect(spy.mock.calls[0][0]).toBe("Delete “Song” from the server?");
            expect(spy.mock.calls[0][1]).toContain("30 days");
            await pressDelete(spy);
            expect(deleteSong).toHaveBeenCalledWith(song());
        });
    });

    it("closes from the backdrop or the back button", async () => {
        await open();
        await act(async () => byProps({ onRequestClose: Function }).props.onRequestClose());
        expect(closed()).toBe(true);
    });
});
