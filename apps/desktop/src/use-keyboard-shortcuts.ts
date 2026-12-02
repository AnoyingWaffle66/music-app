import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PlaybackState } from "./enums/PlaybackState";
import type { PlaybackControllerDesktop } from "./playback-controller";
import { getPlaybackShortcut } from "./shortcuts";
import { useLibraryStore } from "./stores/library-store";
import {
    notify,
    toggleShortcutsDialog,
    useDialogStore,
    useNavigationStore,
} from "./stores/ui-store";
import type { AllPlayerActions } from "./use-player-actions";

const SEEK_STEP_SECONDS = 5;
const VOLUME_STEP = 0.05;
/** Unmuting with nothing to restore (e.g. muted by dragging to 0). */
const DEFAULT_UNMUTE_VOLUME = 0.05;

async function toggleFullscreen() {
    const appWindow = getCurrentWindow();
    await appWindow.setFullscreen(!(await appWindow.isFullscreen()));
}

async function exitFullscreen() {
    const appWindow = getCurrentWindow();
    if (await appWindow.isFullscreen()) await appWindow.setFullscreen(false);
}

function rescanLibrary() {
    const { musicFolder, status, scan, source } = useLibraryStore.getState();

    if (source === "server") {
        notify("Rescanning the server's library…");
        void import("./server/server-session").then(session => session.rescanServerLibrary());
        return;
    }

    if (!musicFolder) {
        notify("Choose a music folder first");
        return;
    }

    if (status === "scanning") return;

    notify("Rescanning music folder…");
    scan(musicFolder).catch(error => console.error(`Failed to rescan music folder: ${error}`));
}

/**
 * App-wide keyboard shortcuts (listed in `SHORTCUT_GROUPS`). Hardware media
 * keys aren't handled here: the OS media session delivers them
 * (`useMediaSession`), and handling both would toggle twice.
 */
export function useKeyboardShortcuts(
    controller: PlaybackControllerDesktop,
    actions: AllPlayerActions
): void {
    useEffect(() => {
        /** Volume to restore on unmute; null when not muted by M. */
        let volumeBeforeMute: number | null = null;

        const setVolume = (volume: number) => {
            const clamped = Math.min(1, Math.max(0, Math.round(volume * 100) / 100));
            actions.player.setVolume(clamped);
        };

        const toggleMute = () => {
            const { volume } = controller.getSnapshot();

            if (volume > 0) {
                volumeBeforeMute = volume;
                setVolume(0);
            } else {
                setVolume(volumeBeforeMute ?? DEFAULT_UNMUTE_VOLUME);
                volumeBeforeMute = null;
            }
        };

        const seekBy = (delta: number) => {
            const { state, position, duration } = controller.getSnapshot();

            if (state === PlaybackState.STOPPED || !controller.queue.getCurrentTrack()) return;

            const target =
                delta > 0 && duration > 0
                    ? Math.min(position + delta, duration)
                    : Math.max(position + delta, 0);

            void controller.seek(target);
        };

        /** Shortcuts that apply everywhere, even in text fields and dialogs. */
        const handleGlobal = (event: KeyboardEvent, mod: boolean): boolean => {
            const plain = !mod && !event.altKey && !event.shiftKey;

            if (plain && event.key === "F11") {
                if (!event.repeat) void toggleFullscreen();
                return true;
            }

            if (plain && event.key === "F1") {
                if (!event.repeat) toggleShortcutsDialog();
                return true;
            }

            // Also stops the WebView from reloading the page.
            if (plain && event.key === "F5") {
                if (!event.repeat) rescanLibrary();
                return true;
            }

            // Also stops the WebView's find bar.
            const find =
                (plain && event.key === "F3") ||
                (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f");

            if (find) {
                if (!useDialogStore.getState().dialog) {
                    useNavigationStore.getState().focusSearch();
                }
                return true;
            }

            return false;
        };

        /** Player shortcuts; skipped while typing or when a dialog is open. */
        const handlePlayer = (event: KeyboardEvent): boolean => {
            const shortcut = getPlaybackShortcut(event);

            switch (shortcut) {
                case "togglePlayback":
                    if (!event.repeat) actions.player.togglePlayback();
                    break;
                case "previous":
                    if (!event.repeat) actions.player.previous();
                    break;
                case "next":
                    if (!event.repeat) actions.player.next();
                    break;
                case "seekBack":
                    seekBy(-SEEK_STEP_SECONDS);
                    break;
                case "seekForward":
                    seekBy(SEEK_STEP_SECONDS);
                    break;
                case "volumeUp":
                    setVolume(controller.getSnapshot().volume + VOLUME_STEP);
                    break;
                case "volumeDown":
                    setVolume(controller.getSnapshot().volume - VOLUME_STEP);
                    break;
                case "toggleMute":
                    if (!event.repeat) toggleMute();
                    break;
            }

            return shortcut !== null;
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented) return;

            const mod = event.ctrlKey || event.metaKey;

            if (handleGlobal(event, mod)) {
                event.preventDefault();
                return;
            }

            // Menus and dialogs claim Escape first (and preventDefault it).
            if (event.key === "Escape") {
                if (!useDialogStore.getState().dialog) void exitFullscreen();
                return;
            }

            if (useDialogStore.getState().dialog) return;

            if (handlePlayer(event)) event.preventDefault();
        };

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [controller, actions]);
}
