import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings } from "../settings";
import { resetStore } from "../test/fixtures";
import {
    confirmDialog,
    goBack,
    goForward,
    navigate,
    notify,
    openAddToPlaylist,
    promptDialog,
    samePage,
    scrollToSettingsSection,
    setActiveSettingsSection,
    setIdleCardOption,
    setIdleHideEnabled,
    setIdleHideSeconds,
    setIdleVisualizerOption,
    setShowVisualizerPage,
    setVisualizerOption,
    toggleShortcutsDialog,
    useDialogStore,
    useIdleSettingStore,
    useNavigationStore,
    useSettingsNavStore,
    useToastStore,
    useVisualizerSettingStore,
} from "./ui-store";

beforeEach(() => {
    resetStore(useNavigationStore);
    resetStore(useDialogStore);
    resetStore(useToastStore);
});

const page = () => useNavigationStore.getState().page;

describe("samePage", () => {
    it("compares pages with their ids", () => {
        expect(samePage({ name: "songs" }, { name: "songs" })).toBe(true);
        expect(samePage({ name: "songs" }, { name: "liked" })).toBe(false);
        expect(samePage({ name: "playlist", playlistId: "a" }, { name: "playlist", playlistId: "b" })).toBe(false);
        expect(samePage({ name: "album", albumKey: "a" }, { name: "album", albumKey: "a" })).toBe(true);
        expect(samePage({ name: "artist", artistKey: "a" }, { name: "artist", artistKey: "b" })).toBe(false);
    });
});

describe("navigation", () => {
    it("goes back and forward through history", () => {
        navigate({ name: "liked" });
        navigate({ name: "liked" }); // same page: no new entry
        navigate({ name: "player" });
        expect(useNavigationStore.getState().back).toHaveLength(2);
        goBack();
        expect(page()).toEqual({ name: "liked" });
        goForward();
        expect(page()).toEqual({ name: "player" });
        goForward(); // nothing ahead
        expect(page()).toEqual({ name: "player" });
        goBack();
        goBack();
        goBack(); // nothing behind
        expect(page()).toEqual({ name: "songs" });
        navigate({ name: "settings" });
        expect(useNavigationStore.getState().forward).toEqual([]);
    });

    it("keeps at most 50 pages of history", () => {
        for (let i = 0; i < 60; i++) navigate({ name: "playlist", playlistId: `p${i}` });
        expect(useNavigationStore.getState().back).toHaveLength(50);
    });

    it("forgets a deleted playlist without leaving repeats", () => {
        navigate({ name: "playlist", playlistId: "x" });
        navigate({ name: "liked" });
        navigate({ name: "playlist", playlistId: "x" });
        navigate({ name: "liked" });
        navigate({ name: "player" });
        goBack();
        // back: songs, x, liked, x ; page: liked ; forward: player
        useNavigationStore.getState().removePlaylistFromHistory("x");
        expect(useNavigationStore.getState().back).toEqual([{ name: "songs" }]);
        expect(useNavigationStore.getState().forward).toEqual([{ name: "player" }]);
    });

    it("drops the current page from the end of forward history", () => {
        navigate({ name: "liked" });
        navigate({ name: "playlist", playlistId: "x" });
        navigate({ name: "songs" });
        goBack();
        goBack();
        // page: liked; forward: songs, x
        useNavigationStore.setState({ forward: [{ name: "liked" }, { name: "playlist", playlistId: "x" }] });
        useNavigationStore.getState().removePlaylistFromHistory("x");
        expect(useNavigationStore.getState().forward).toEqual([]);
    });

    it("toggles and shows the queue", () => {
        useNavigationStore.getState().toggleQueue();
        expect(useNavigationStore.getState().queueVisible).toBe(true);
        useNavigationStore.getState().toggleQueue();
        useNavigationStore.getState().showQueue();
        expect(useNavigationStore.getState()).toMatchObject({ queueVisible: true, page: { name: "player" } });
    });

    it("focuses search on the Songs page, or in place on lists that search themselves", () => {
        navigate({ name: "player" });
        useNavigationStore.getState().focusSearch();
        expect(useNavigationStore.getState()).toMatchObject({ page: { name: "songs" }, searchFocusPending: true });
        navigate({ name: "liked" });
        useNavigationStore.getState().focusSearch();
        expect(page()).toEqual({ name: "liked" });
        navigate({ name: "playlist", playlistId: "p" });
        useNavigationStore.getState().focusSearch();
        expect(page().name).toBe("playlist");
    });
});

describe("settings sections", () => {
    it("scrolls to a section with a fresh nonce each time", () => {
        scrollToSettingsSection("server");
        const first = useSettingsNavStore.getState().scrollRequest!;
        scrollToSettingsSection("server");
        const second = useSettingsNavStore.getState().scrollRequest!;
        expect(first.id).toBe("server");
        expect(second.nonce).toBeGreaterThan(first.nonce);
        expect(useSettingsNavStore.getState().activeSection).toBe("server");
    });

    it("only updates the active section when it changes", () => {
        setActiveSettingsSection("player");
        const state = useSettingsNavStore.getState();
        setActiveSettingsSection("player");
        expect(useSettingsNavStore.getState()).toBe(state);
    });
});

describe("idle and visualizer settings", () => {
    it("updates the stores and saves the settings", () => {
        setIdleHideEnabled(false);
        setIdleHideSeconds(30);
        setIdleCardOption({ hideCover: true });
        setIdleVisualizerOption({ enabled: true });
        setVisualizerOption({ style: "wave" });
        expect(useIdleSettingStore.getState()).toMatchObject({
            idleHideEnabled: false,
            idleHideSeconds: 30,
            idleCard: { hideCover: true },
            idleVisualizer: { enabled: true },
        });
        expect(useVisualizerSettingStore.getState().visualizer.style).toBe("wave");
        expect(loadSettings()).toMatchObject({ idleHideSeconds: 30, visualizer: { style: "wave" }, idleCard: { hideCover: true } });
    });

    it("leaves the Visualizer page when its link is hidden", () => {
        navigate({ name: "visualizer" });
        setShowVisualizerPage(false);
        expect(page()).toEqual({ name: "player" });
        navigate({ name: "songs" });
        setShowVisualizerPage(true);
        setShowVisualizerPage(false);
        expect(page()).toEqual({ name: "songs" });
        expect(loadSettings().showVisualizerPage).toBe(false);
    });
});

describe("toasts", () => {
    it("shows one message at a time and dismisses it", () => {
        vi.useFakeTimers();
        notify("one");
        notify("two", 1000);
        expect(useToastStore.getState().toasts.map(t => t.message)).toEqual(["two"]);
        vi.advanceTimersByTime(1000);
        expect(useToastStore.getState().toasts).toEqual([]);
        vi.advanceTimersByTime(3000); // the first one's timer finds nothing
        expect(useToastStore.getState().toasts).toEqual([]);
    });
});

describe("dialogs", () => {
    it("resolves a confirm dialog", async () => {
        const answer = confirmDialog({ title: "t", message: "m", confirmLabel: "OK" });
        const dialog = useDialogStore.getState().dialog;
        expect(dialog?.type).toBe("confirm");
        if (dialog?.type === "confirm") dialog.resolve(true);
        await expect(answer).resolves.toBe(true);
    });

    it("cancels an open confirm or prompt when another dialog opens", async () => {
        const confirm = confirmDialog({ title: "t", message: "m", confirmLabel: "OK" });
        const prompt = promptDialog({ title: "Name", confirmLabel: "Save" });
        await expect(confirm).resolves.toBe(false);
        expect(useDialogStore.getState().dialog).toMatchObject({ type: "prompt", initialValue: "" });
        openAddToPlaylist(["a"]);
        await expect(prompt).resolves.toBeNull();
        expect(useDialogStore.getState().dialog).toEqual({ type: "addToPlaylist", trackIds: ["a"] });
    });

    it("toggles the shortcuts dialog", () => {
        toggleShortcutsDialog();
        expect(useDialogStore.getState().dialog).toEqual({ type: "shortcuts" });
        toggleShortcutsDialog();
        expect(useDialogStore.getState().dialog).toBeNull();
        useDialogStore.getState().close();
    });
});
