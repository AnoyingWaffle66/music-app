import { create } from "zustand";

import {
    loadSettings,
    mergeSettings,
    type IdleCardSettings,
    type IdleVisualizerSettings,
    type VisualizerSettings,
} from "../settings";
import type { SettingsSectionId } from "../pages/settings/settings-sections";

/* ---------- Navigation ---------- */

export type Page =
    | { name: "songs" }
    | { name: "playlists" }
    | { name: "playlist"; playlistId: string }
    | { name: "albums" }
    | { name: "album"; albumKey: string }
    | { name: "artists" }
    | { name: "artist"; artistKey: string }
    | { name: "liked" }
    | { name: "history" }
    | { name: "player" }
    | { name: "visualizer" }
    | { name: "downloads" }
    | { name: "settings" };

export function samePage(a: Page, b: Page): boolean {
    if (a.name === "playlist" && b.name === "playlist") {
        return a.playlistId === b.playlistId;
    }

    if (a.name === "album" && b.name === "album") return a.albumKey === b.albumKey;
    if (a.name === "artist" && b.name === "artist") return a.artistKey === b.artistKey;

    return a.name === b.name;
}

const MAX_HISTORY = 50;

/** Drops consecutive repeats, e.g. left behind after removing a page between them. */
function dedupeAdjacent(pages: Page[]): Page[] {
    return pages.filter((page, i) => i === 0 || !samePage(page, pages[i - 1]));
}

interface NavigationState {
    page: Page;
    /** Pages to return to with Back, most recent last. */
    back: Page[];
    /** Pages to return to with Forward, most recent last. */
    forward: Page[];
    /** Whether the queue panel on the Player page is expanded. */
    queueVisible: boolean;
    navigate: (page: Page) => void;
    goBack: () => void;
    goForward: () => void;
    /** Forgets a deleted playlist so Back/Forward never land on it. */
    removePlaylistFromHistory: (playlistId: string) => void;
    toggleQueue: () => void;
    /** Opens the Player page with the queue expanded. */
    showQueue: () => void;
    /** Set by Ctrl+F; the Songs page focuses its search box and clears it. */
    searchFocusPending: boolean;
    /** Opens the Songs page with its search box focused. */
    focusSearch: () => void;
}

export const useNavigationStore = create<NavigationState>((set, get) => ({
    page: { name: "songs" },
    back: [],
    forward: [],
    queueVisible: false,
    navigate: page =>
        set(state => {
            if (samePage(state.page, page)) return {};

            return {
                page,
                back: [...state.back, state.page].slice(-MAX_HISTORY),
                forward: [],
            };
        }),
    goBack: () =>
        set(state => {
            const previous = state.back.at(-1);
            if (!previous) return {};

            return {
                page: previous,
                back: state.back.slice(0, -1),
                forward: [...state.forward, state.page],
            };
        }),
    goForward: () =>
        set(state => {
            const next = state.forward.at(-1);
            if (!next) return {};

            return {
                page: next,
                back: [...state.back, state.page],
                forward: state.forward.slice(0, -1),
            };
        }),
    removePlaylistFromHistory: playlistId =>
        set(state => {
            const keep = (p: Page) => !(p.name === "playlist" && p.playlistId === playlistId);
            const back = dedupeAdjacent(state.back.filter(keep));
            const forward = dedupeAdjacent(state.forward.filter(keep));

            // Don't leave the current page as the next step in either direction.
            if (back.length > 0 && samePage(back[back.length - 1], state.page)) back.pop();
            if (forward.length > 0 && samePage(forward[forward.length - 1], state.page)) forward.pop();

            return { back, forward };
        }),
    toggleQueue: () => set(state => ({ queueVisible: !state.queueVisible })),
    showQueue: () => {
        get().navigate({ name: "player" });
        set({ queueVisible: true });
    },
    searchFocusPending: false,
    focusSearch: () => {
        get().navigate({ name: "songs" });
        set({ searchFocusPending: true });
    },
}));

export const navigate = (page: Page) => useNavigationStore.getState().navigate(page);
export const goBack = () => useNavigationStore.getState().goBack();
export const goForward = () => useNavigationStore.getState().goForward();

/* ---------- Settings sections ---------- */

interface SettingsNavState {
    /** The section highlighted in the settings sidebar. */
    activeSection: SettingsSectionId;
    /** Set by the sidebar; the Settings page scrolls to it. The nonce repeats a click. */
    scrollRequest: { id: SettingsSectionId; nonce: number } | null;
}

export const useSettingsNavStore = create<SettingsNavState>(() => ({
    activeSection: "music-folder",
    scrollRequest: null,
}));

let scrollRequestNonce = 0;

export function scrollToSettingsSection(id: SettingsSectionId): void {
    useSettingsNavStore.setState({
        activeSection: id,
        scrollRequest: { id, nonce: ++scrollRequestNonce },
    });
}

export function setActiveSettingsSection(id: SettingsSectionId): void {
    if (useSettingsNavStore.getState().activeSection !== id) {
        useSettingsNavStore.setState({ activeSection: id });
    }
}

/* ---------- Idle mode ---------- */

interface IdleSettingState {
    /** Whether the Player page hides the bars after `idleHideSeconds` of inactivity. */
    idleHideEnabled: boolean;
    idleHideSeconds: number;
    /** How the Player page's "Now Playing" card looks while idle. */
    idleCard: IdleCardSettings;
    /** The visualizer shown on the Player page while idle. */
    idleVisualizer: IdleVisualizerSettings;
}

export const useIdleSettingStore = create<IdleSettingState>(() => {
    const { idleHideEnabled, idleHideSeconds, idleCard, idleVisualizer } = loadSettings();
    return { idleHideEnabled, idleHideSeconds, idleCard, idleVisualizer };
});

export function setIdleVisualizerOption(partial: Partial<IdleVisualizerSettings>): void {
    const idleVisualizer = { ...useIdleSettingStore.getState().idleVisualizer, ...partial };

    useIdleSettingStore.setState({ idleVisualizer });
    mergeSettings({ idleVisualizer });
}

export function setIdleCardOption(partial: Partial<IdleCardSettings>): void {
    const idleCard = { ...useIdleSettingStore.getState().idleCard, ...partial };

    useIdleSettingStore.setState({ idleCard });
    mergeSettings({ idleCard });
}

/** Whether idle mode is currently active (set by `useIdleMode`). */
export const useIdleModeStore = create<{ active: boolean }>(() => ({ active: false }));

export function setIdleHideEnabled(idleHideEnabled: boolean): void {
    useIdleSettingStore.setState({ idleHideEnabled });
    mergeSettings({ idleHideEnabled });
}

export function setIdleHideSeconds(idleHideSeconds: number): void {
    useIdleSettingStore.setState({ idleHideSeconds });
    mergeSettings({ idleHideSeconds });
}

/* ---------- Visualizer ---------- */

interface VisualizerSettingState {
    visualizer: VisualizerSettings;
    /** Whether the sidebar links to the Visualizer page. */
    showVisualizerPage: boolean;
}

export const useVisualizerSettingStore = create<VisualizerSettingState>(() => {
    const { visualizer, showVisualizerPage } = loadSettings();
    return { visualizer, showVisualizerPage };
});

export function setVisualizerOption(partial: Partial<VisualizerSettings>): void {
    const visualizer = { ...useVisualizerSettingStore.getState().visualizer, ...partial };

    useVisualizerSettingStore.setState({ visualizer });
    mergeSettings({ visualizer });
}

export function setShowVisualizerPage(showVisualizerPage: boolean): void {
    useVisualizerSettingStore.setState({ showVisualizerPage });
    mergeSettings({ showVisualizerPage });

    // Don't leave the user on a page that no longer has a sidebar link.
    if (!showVisualizerPage && useNavigationStore.getState().page.name === "visualizer") {
        navigate({ name: "player" });
    }
}

/* ---------- Toasts ---------- */

interface Toast {
    id: number;
    message: string;
}

interface ToastState {
    toasts: Toast[];
    dismiss: (id: number) => void;
}

const TOAST_DURATION_MS = 3000;
let nextToastId = 0;

export const useToastStore = create<ToastState>(set => ({
    toasts: [],
    dismiss: id => set(state => ({ toasts: state.toasts.filter(t => t.id !== id) })),
}));

/**
 * Shows a short, self-dismissing message at the bottom of the window. A new
 * message replaces the previous one rather than stacking.
 */
export function notify(message: string, durationMs = TOAST_DURATION_MS): void {
    const id = ++nextToastId;

    useToastStore.setState({ toasts: [{ id, message }] });
    setTimeout(() => useToastStore.getState().dismiss(id), durationMs);
}

/* ---------- Dialogs ---------- */

interface ConfirmationOptions {
    title: string;
    message: string;
    confirmLabel: string;
    declineLabel?: string;
    destructive?: boolean;
}

export type DialogRequest =
    | (ConfirmationOptions & {
          type: "confirm";
          resolve: (choice: boolean | null) => void;
      })
    | {
          type: "prompt";
          title: string;
          /** Shown above the input. */
          message?: string;
          initialValue: string;
          placeholder?: string;
          /** Defaults to 100 (names); links need more. */
          maxLength?: number;
          /** Keeps the confirm button disabled until this returns true. */
          isValid?: (value: string) => boolean;
          confirmLabel: string;
          resolve: (value: string | null) => void;
      }
    | { type: "addToPlaylist"; trackIds: string[] }
    | { type: "shortcuts" };

interface DialogState {
    dialog: DialogRequest | null;
    close: () => void;
}

export const useDialogStore = create<DialogState>(set => ({
    dialog: null,
    close: () => set({ dialog: null }),
}));

/** Opening a dialog while another is open cancels the first one. */
function openDialog(dialog: DialogRequest) {
    const previous = useDialogStore.getState().dialog;

    if (previous?.type === "confirm") previous.resolve(null);
    if (previous?.type === "prompt") previous.resolve(null);

    useDialogStore.setState({ dialog });
}

/** Resolves to null when the dialog is dismissed without choosing either button. */
export function chooseDialog(options: ConfirmationOptions): Promise<boolean | null> {
    return new Promise(resolve => openDialog({ type: "confirm", ...options, resolve }));
}

export async function confirmDialog(options: ConfirmationOptions): Promise<boolean> {
    return (await chooseDialog(options)) === true;
}

/** Resolves with the trimmed text, or null if cancelled. */
export function promptDialog(options: {
    title: string;
    message?: string;
    initialValue?: string;
    placeholder?: string;
    maxLength?: number;
    isValid?: (value: string) => boolean;
    confirmLabel: string;
}): Promise<string | null> {
    return new Promise(resolve =>
        openDialog({
            type: "prompt",
            initialValue: "",
            ...options,
            resolve,
        })
    );
}

export function openAddToPlaylist(trackIds: string[]): void {
    openDialog({ type: "addToPlaylist", trackIds });
}

/** Opens the keyboard shortcuts dialog, or closes it if it's already open. */
export function toggleShortcutsDialog(): void {
    const { dialog, close } = useDialogStore.getState();

    if (dialog?.type === "shortcuts") close();
    else openDialog({ type: "shortcuts" });
}
