import { act, renderHook } from "@testing-library/react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useFolder } from "../library/folder";
import { useOffline } from "../offline/downloads";
import { usePeerSession } from "../peer/peer-session";
import { player } from "../playback/controller";
import { shallowEqual, usePlayer, usePlayerSelector } from "../playback/use-player";
import { useSession } from "../server/session";
import { updateSettings } from "../settings";
import { closePrompt, promptText, usePrompt } from "./prompt-store";
import { closeTrackSheet, openTrackSheet, useTrackSheet } from "./track-sheet";
import { useAmbient } from "./use-ambient";
import { useCanPlay } from "./useCanPlay";
import { useLatestCallback } from "./use-latest-callback";

jest.mock("expo-keep-awake", () => ({ activateKeepAwakeAsync: jest.fn(async () => {}), deactivateKeepAwake: jest.fn(async () => {}) }));

const song = (id: string) => ({ id, title: id, sourceId: "s", uri: `/m/${id}.m4a` });

describe("prompt and track sheet stores", () => {
    it("opens a prompt with fresh state each time, and closes it", () => {
        const onSubmit = jest.fn();
        promptText("Rename", "Name", "Old", onSubmit, { confirm: "Rename" });
        expect(usePrompt.getState()).toMatchObject({ title: "Rename", label: "Name", value: "Old", onSubmit, options: { confirm: "Rename" }, seq: 1 });
        promptText("Other", "L", "", onSubmit);
        expect(usePrompt.getState()).toMatchObject({ options: {}, seq: 2 });
        closePrompt();
        expect(usePrompt.getState().onSubmit).toBeNull();
    });

    it("opens a song's sheet with where it was pressed", () => {
        openTrackSheet(song("a"), { playlistId: "p", entryId: "e" });
        expect(useTrackSheet.getState()).toEqual({ track: song("a"), context: { playlistId: "p", entryId: "e" } });
        openTrackSheet(song("b"));
        expect(useTrackSheet.getState().context).toEqual({});
        closeTrackSheet();
        expect(useTrackSheet.getState().track).toBeNull();
    });
});

describe("useLatestCallback", () => {
    it("keeps one function that calls the latest one", async () => {
        const first = jest.fn(() => 1);
        const second = jest.fn(() => 2);
        const { result, rerender } = await renderHook(({ fn }: { fn: () => number }) => useLatestCallback(fn), { initialProps: { fn: first } });
        const stable = result.current;
        await rerender({ fn: second });
        expect(result.current).toBe(stable);
        expect(result.current()).toBe(2);
        expect(first).not.toHaveBeenCalled();
    });
});

describe("useCanPlay", () => {
    beforeEach(() => {
        updateSettings({ peer: false });
        useSession.setState({ status: { kind: "none" } });
        usePeerSession.setState({ status: null });
        useOffline.setState({ kept: new Set() });
        useFolder.setState({ paths: new Map() });
    });

    it("plays songs on the phone, or anything while the server or a device answers", async () => {
        const { result } = await renderHook(() => useCanPlay());
        expect(result.current("a")).toBe(false);
        await act(async () => useOffline.setState({ kept: new Set(["a"]) }));
        expect(result.current("a")).toBe(true);
        await act(async () => useFolder.setState({ paths: new Map([["b", "/m/b"]]) }));
        expect(result.current("b")).toBe(true);
        expect(result.current("c")).toBe(false);
        await act(async () => useSession.setState({ status: { kind: "online" } }));
        expect(result.current("c")).toBe(true);
    });

    it("counts another device being online only while syncing with devices", async () => {
        const online = { enabled: true, devices: [{ thisDevice: false, online: true }] } as never;
        usePeerSession.setState({ status: online });
        const { result } = await renderHook(() => useCanPlay());
        expect(result.current("c")).toBe(false);
        await act(async () => updateSettings({ peer: true }));
        expect(result.current("c")).toBe(true);
    });
});

describe("useAmbient", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        updateSettings({ playerKeepAwake: false, ambientAfterSeconds: 5 });
        jest.mocked(activateKeepAwakeAsync).mockClear();
        jest.mocked(deactivateKeepAwake).mockClear();
    });
    afterEach(() => jest.useRealTimers());

    it("fades the controls after the set time while playing, and a touch brings them back", async () => {
        const { result, rerender } = await renderHook(({ playing }: { playing: boolean }) => useAmbient(playing), { initialProps: { playing: true } });
        expect(result.current.ambient).toBe(false);
        await act(async () => jest.advanceTimersByTime(5000));
        expect(result.current.ambient).toBe(true);

        // A finger down keeps it as it was until it lifts.
        await act(async () => result.current.hold());
        expect(result.current.ambient).toBe(true);
        await act(async () => result.current.release());
        expect(result.current.ambient).toBe(false);
        await act(async () => jest.advanceTimersByTime(4999));
        expect(result.current.ambient).toBe(false);
        await act(async () => result.current.hold());
        await act(async () => jest.advanceTimersByTime(10_000));
        // Held from outside ambient mode: stays out while the finger is down.
        expect(result.current.ambient).toBe(false);
        await act(async () => result.current.release());

        await act(async () => jest.advanceTimersByTime(5000));
        expect(result.current.ambient).toBe(true);
        await rerender({ playing: false });
        expect(result.current.ambient).toBe(false);
    });

    it("never fades with the setting off", async () => {
        updateSettings({ ambientAfterSeconds: 0 });
        const { result } = await renderHook(() => useAmbient(true));
        await act(async () => jest.advanceTimersByTime(60_000));
        expect(result.current.ambient).toBe(false);
    });

    it("keeps the screen on while playing, if chosen", async () => {
        updateSettings({ playerKeepAwake: true });
        const { rerender, unmount } = await renderHook(({ playing }: { playing: boolean }) => useAmbient(playing), { initialProps: { playing: false } });
        expect(activateKeepAwakeAsync).not.toHaveBeenCalled();
        await rerender({ playing: true });
        expect(activateKeepAwakeAsync).toHaveBeenCalledWith("player");
        await unmount();
        expect(deactivateKeepAwake).toHaveBeenCalledWith("player");
    });
});

describe("usePlayer", () => {
    it("follows the player, re-rendering a selector only when its part changes", async () => {
        // On the phone, so queueing them fetches nothing.
        useFolder.setState({ paths: new Map([["x", "/m/x.m4a"], ["y", "/m/y.m4a"]]) });
        const full = await renderHook(() => usePlayer());
        let renders = 0;
        const select = jest.fn((s: { shuffle: boolean }) => s.shuffle);
        const part = await renderHook(() => {
            renders++;
            return usePlayerSelector(select);
        });
        const before = renders;
        await act(async () => player.enqueue(song("x")));
        expect(full.result.current.queueVersion).toBe(player.queue.getVersion());
        expect(renders).toBe(before);
        await act(async () => player.setShuffle(!part.result.current));
        expect(renders).toBe(before + 1);

        const obj = await renderHook(() => usePlayerSelector(s => ({ shuffle: s.shuffle }), shallowEqual));
        const first = obj.result.current;
        await act(async () => player.enqueue(song("y")));
        expect(obj.result.current).toBe(first);
    });

    it("compares objects field by field", () => {
        expect(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" })).toBe(true);
        expect(shallowEqual({ a: 1 }, { a: 2 })).toBe(false);
        expect(shallowEqual({ a: 1 }, { a: 1, b: 2 } as { a: number })).toBe(false);
    });
});
