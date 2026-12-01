/** True for targets that handle typing themselves (text fields, selects). */
export function isEditable(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;

    return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target.isContentEditable
    );
}

/** Controls whose own Space/arrow handling must win over app shortcuts. */
const INTERACTIVE_SELECTOR =
    "button, a[href], summary, [role='button'], [role='slider'], [role='checkbox'], [role='switch'], [role='menuitem'], [role='tab']";

/** True for text fields and controls that use Space or the arrow keys. */
export function isInteractive(target: EventTarget | null): boolean {
    if (isEditable(target)) return true;

    return target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null;
}

export type PlaybackShortcut =
    | "togglePlayback"
    | "seekBack"
    | "seekForward"
    | "previous"
    | "next"
    | "volumeUp"
    | "volumeDown"
    | "toggleMute";

/**
 * The in-app playback shortcut `event` triggers, or null. Ignores typing in
 * text fields, and plain keys on controls that use them (Space on a button,
 * arrows on a slider).
 */
export function getPlaybackShortcut(event: KeyboardEvent): PlaybackShortcut | null {
    if (event.altKey || event.shiftKey || isEditable(event.target)) return null;

    if (event.ctrlKey || event.metaKey) {
        switch (event.key) {
            case "ArrowLeft":
                return "previous";
            case "ArrowRight":
                return "next";
            case "ArrowUp":
                return "volumeUp";
            case "ArrowDown":
                return "volumeDown";
        }

        return null;
    }

    if (isInteractive(event.target)) return null;

    switch (event.key) {
        case " ":
            return "togglePlayback";
        case "ArrowLeft":
            return "seekBack";
        case "ArrowRight":
            return "seekForward";
        case "m":
        case "M":
            return "toggleMute";
    }

    return null;
}

/** Hardware media/volume keys, as the WebView reports them while focused. */
const MEDIA_KEYS = new Set([
    "MediaPlayPause",
    "MediaPlay",
    "MediaPause",
    "MediaStop",
    "MediaTrackNext",
    "MediaTrackPrevious",
    "MediaFastForward",
    "MediaRewind",
    "AudioVolumeUp",
    "AudioVolumeDown",
    "AudioVolumeMute",
]);

/** Held on their own while reaching for a chord like Ctrl+→. */
const MODIFIER_KEYS = new Set(["Control", "Meta", "Alt", "Shift"]);

/**
 * Whether a key press only controls playback, so it shouldn't end idle mode:
 * media keys, playback shortcuts and bare modifiers.
 */
export function isPlaybackKey(event: KeyboardEvent): boolean {
    return (
        MEDIA_KEYS.has(event.key) ||
        MODIFIER_KEYS.has(event.key) ||
        getPlaybackShortcut(event) !== null
    );
}

export const IS_MAC = /mac/i.test(navigator.userAgent);

/** Ctrl on Windows/Linux, Cmd on macOS. */
export const MOD_LABEL = IS_MAC ? "⌘" : "Ctrl";

export interface Shortcut {
    keys: string[];
    description: string;
}

export interface ShortcutGroup {
    title: string;
    shortcuts: Shortcut[];
}

/** Shown in the F1 dialog; keep in sync with `useKeyboardShortcuts`. */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
    {
        title: "Playback",
        shortcuts: [
            { keys: ["Space"], description: "Play / pause" },
            { keys: ["←", "→"], description: "Seek back / forward 5 seconds" },
            { keys: [`${MOD_LABEL}+←`, `${MOD_LABEL}+→`], description: "Previous / next song" },
            { keys: [`${MOD_LABEL}+↓`, `${MOD_LABEL}+↑`], description: "Volume down / up" },
            { keys: ["M"], description: "Mute / unmute" },
            {
                keys: ["Media keys"],
                description: "Play / pause, next, previous (also while the app is in the background)",
            },
        ],
    },
    {
        title: "App",
        shortcuts: [
            { keys: [`${MOD_LABEL}+F`, "F3"], description: "Search songs" },
            { keys: ["F5"], description: "Rescan music folder" },
            { keys: ["F11"], description: "Toggle fullscreen" },
            { keys: ["Alt+←", "Alt+→"], description: "Back / forward" },
            { keys: ["F1"], description: "Show keyboard shortcuts" },
        ],
    },
];
