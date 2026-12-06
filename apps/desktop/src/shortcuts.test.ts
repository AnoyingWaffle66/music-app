import { describe, expect, it } from "vitest";
import { getPlaybackShortcut, isEditable, isInteractive, isPlaybackKey, MOD_LABEL, SHORTCUT_GROUPS } from "./shortcuts";

function key(key: string, target: EventTarget = document.body, mods: Partial<KeyboardEventInit> = {}): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key, ...mods });
    Object.defineProperty(event, "target", { value: target });
    return event;
}

const el = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return host.firstElementChild as HTMLElement;
};

describe("isEditable / isInteractive", () => {
    it("knows text fields and controls", () => {
        expect(isEditable(el("<input>"))).toBe(true);
        expect(isEditable(el("<textarea></textarea>"))).toBe(true);
        expect(isEditable(el("<select></select>"))).toBe(true);
        const editable = el("<div></div>");
        Object.defineProperty(editable, "isContentEditable", { value: true });
        expect(isEditable(editable)).toBe(true);
        // jsdom leaves isContentEditable undefined where browsers say false.
        expect(isEditable(el("<div></div>"))).toBeFalsy();
        expect(isEditable(null)).toBe(false);
        expect(isEditable(window)).toBe(false);

        expect(isInteractive(el("<input>"))).toBe(true);
        expect(isInteractive(el("<button><span>x</span></button>").firstElementChild)).toBe(true);
        expect(isInteractive(el("<div role='slider'></div>"))).toBe(true);
        expect(isInteractive(el("<div></div>"))).toBe(false);
        expect(isInteractive(null)).toBe(false);
    });
});

describe("getPlaybackShortcut", () => {
    it("maps plain keys", () => {
        expect(getPlaybackShortcut(key(" "))).toBe("togglePlayback");
        expect(getPlaybackShortcut(key("ArrowLeft"))).toBe("seekBack");
        expect(getPlaybackShortcut(key("ArrowRight"))).toBe("seekForward");
        expect(getPlaybackShortcut(key("m"))).toBe("toggleMute");
        expect(getPlaybackShortcut(key("M"))).toBe("toggleMute");
        expect(getPlaybackShortcut(key("x"))).toBeNull();
    });

    it("maps Ctrl/Cmd chords, even on controls", () => {
        const button = el("<button></button>");
        expect(getPlaybackShortcut(key("ArrowLeft", button, { ctrlKey: true }))).toBe("previous");
        expect(getPlaybackShortcut(key("ArrowRight", button, { metaKey: true }))).toBe("next");
        expect(getPlaybackShortcut(key("ArrowUp", button, { ctrlKey: true }))).toBe("volumeUp");
        expect(getPlaybackShortcut(key("ArrowDown", button, { ctrlKey: true }))).toBe("volumeDown");
        expect(getPlaybackShortcut(key("f", button, { ctrlKey: true }))).toBeNull();
    });

    it("leaves typing, Alt/Shift and controls' own keys alone", () => {
        expect(getPlaybackShortcut(key(" ", el("<input>")))).toBeNull();
        expect(getPlaybackShortcut(key("ArrowLeft", el("<input>"), { ctrlKey: true }))).toBeNull();
        expect(getPlaybackShortcut(key("ArrowLeft", document.body, { altKey: true }))).toBeNull();
        expect(getPlaybackShortcut(key(" ", document.body, { shiftKey: true }))).toBeNull();
        expect(getPlaybackShortcut(key(" ", el("<button></button>")))).toBeNull();
    });
});

describe("isPlaybackKey", () => {
    it("counts media keys, modifiers and shortcuts", () => {
        expect(isPlaybackKey(key("MediaPlayPause"))).toBe(true);
        expect(isPlaybackKey(key("Control"))).toBe(true);
        expect(isPlaybackKey(key(" "))).toBe(true);
        expect(isPlaybackKey(key("a"))).toBe(false);
    });
});

describe("SHORTCUT_GROUPS", () => {
    it("labels chords for this platform", () => {
        expect(MOD_LABEL).toBe("Ctrl");
        expect(SHORTCUT_GROUPS.flatMap(g => g.shortcuts).some(s => s.keys.includes("Ctrl+F"))).toBe(true);
    });
});
