import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { track } from "../../test/fixtures";
import { onInvoke } from "../../test/tauri";
import { Queue } from "./queue";
import type { QueueActions } from "./types";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);

const songs = ["a", "b", "c", "d"].map(id => track({ id, title: id.toUpperCase(), artist: id === "a" ? "Band" : undefined }));
const entry = (id: string) => ({ entryId: `q-${id}`, track: track({ id, title: `Queued ${id}` }) });

const actions = (): QueueActions => ({
    playMain: vi.fn(),
    playPriority: vi.fn(),
    togglePlayback: vi.fn(),
    addToQueue: vi.fn(),
    removeFromQueue: vi.fn(),
    clearQueued: vi.fn(),
    moveQueued: vi.fn(),
    moveUpcoming: vi.fn(),
    queueUpcoming: vi.fn(),
    removeUpcoming: vi.fn(),
});

/**
 * Sizes like the real layout: the list 600px tall, rows 64px and section
 * headers 33px, so the virtualizer's offsets match the app's.
 */
function layout() {
    const size = (el: Element) => {
        if (el.classList.contains("queue__list")) return 600;
        if (el.classList.contains("queue__virtual-item")) return el.querySelector(".queue__section") ? 33 : 64;
        return 0;
    };
    const spies = [
        vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
            const h = size(this);
            return { top: 0, left: 0, width: 300, height: h, right: 300, bottom: h, x: 0, y: 0, toJSON() {} } as DOMRect;
        }),
        vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
            return size(this);
        }),
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300),
        vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
            return size(this);
        }),
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300),
    ];
    return () => spies.forEach(s => s.mockRestore());
}

let restore: () => void;
beforeEach(() => {
    restore = layout();
    onInvoke("get_track_artwork", null);
});
afterEach(() => restore());

function queue(props: Partial<Parameters<typeof Queue>[0]> = {}) {
    const a = actions();
    const result = render(<Queue tracks={songs} currentIndex={0} priorityEntries={[entry("x"), entry("y")]} priorityCurrent={null} isLooping={false} isPlaying actions={a} className="shown" {...props} />);
    return { ...result, actions: a };
}

const drag = (title: string, fromY: number, toY: number) => {
    fireEvent.pointerDown(screen.getByText(title).closest(".queue__item")!, { button: 0, clientY: fromY });
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: toY })));
    act(() => void window.dispatchEvent(new MouseEvent("pointerup")));
};

describe("Queue", () => {
    it("lists the current song, the queued songs and what's next", () => {
        queue();
        expect(document.querySelector(".queue")).toHaveClass("queue shown");
        expect(screen.getByText("Playing")).toBeInTheDocument();
        expect(screen.getByText("Next in queue")).toBeInTheDocument();
        expect(screen.getByText("Next up")).toBeInTheDocument();
        expect([...document.querySelectorAll(".queue__title")].map(el => el.textContent)).toEqual(["A", "Queued x", "Queued y", "B", "C", "D"]);
        expect(screen.getByText("Band")).toBeInTheDocument();
    });

    it("says when it's empty", () => {
        queue({ tracks: [], currentIndex: -1, priorityEntries: [] });
        expect(screen.getByText("No tracks in queue")).toBeInTheDocument();
    });

    it("plays rows and toggles the current one", async () => {
        const { actions: a } = queue();
        await userEvent.click(screen.getByRole("button", { name: "Pause A" }));
        expect(a.togglePlayback).toHaveBeenCalled();
        await userEvent.click(screen.getByRole("button", { name: "Play Queued x" }));
        expect(a.playPriority).toHaveBeenCalledWith("q-x");
        await userEvent.dblClick(screen.getByText("C"));
        expect(a.playMain).toHaveBeenCalledWith(2);
        await userEvent.dblClick(screen.getByText("A"));
        expect(a.togglePlayback).toHaveBeenCalledTimes(1);
        await userEvent.click(screen.getByRole("button", { name: "Add B to queue" }));
        expect(a.addToQueue).toHaveBeenCalledWith(songs[1]);
        await userEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(a.clearQueued).toHaveBeenCalled();
    });

    it("shows Play on a paused current song", () => {
        queue({ isPlaying: false });
        expect(screen.getByRole("button", { name: "Play A" })).toBeInTheDocument();
    });

    it("opens row menus, closing them on scroll or when the queue changes", async () => {
        const { actions: a, rerender } = queue();
        const more = screen.getByRole("button", { name: "More options for Queued y" });
        await userEvent.click(more);
        await userEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
        expect(a.moveQueued).toHaveBeenCalledWith("q-y", 0);
        // The current song's row isn't draggable, so its button toggles.
        const currentMore = screen.getByRole("button", { name: "More options for A" });
        await userEvent.click(currentMore);
        await userEvent.click(currentMore);
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.contextMenu(screen.getByText("C"));
        expect(screen.getByRole("menuitem", { name: "Play next" })).toBeInTheDocument();
        fireEvent.scroll(document.querySelector(".queue__list")!);
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.contextMenu(screen.getByText("C"));
        rerender(<Queue tracks={songs} currentIndex={1} priorityEntries={[]} priorityCurrent={null} isLooping={false} isPlaying actions={a} />);
        expect(screen.queryByRole("menu")).toBeNull();
    });

    // Known bug, see docs/test-findings.md: pressing the button on a
    // draggable row closes the menu (drag start), then the click reopens it.
    it.fails("closes a draggable row's menu with its More options button", async () => {
        queue();
        const more = screen.getByRole("button", { name: "More options for Queued y" });
        await userEvent.click(more);
        await userEvent.click(more);
        expect(screen.queryByRole("menu")).toBeNull();
    });

    // Offsets: A 0, header 66, x 101, y 167, header 233, B 268, C 334, D 400.
    it("reorders queued songs by dragging", () => {
        const { actions: a } = queue();
        drag("Queued y", 180, 110);
        expect(a.moveQueued).toHaveBeenCalledWith("q-y", 0);
        // Above the first queued song is where it already is.
        drag("Queued x", 110, 0);
        expect(a.moveQueued).toHaveBeenCalledTimes(1);
        drag("Queued x", 110, 1000);
        expect(a.moveQueued).toHaveBeenLastCalledWith("q-x", 1);
    });

    it("moves upcoming songs, or into the queued songs", () => {
        const { actions: a } = queue();
        drag("B", 280, 380);
        expect(a.moveUpcoming).toHaveBeenCalledWith(0, 1);
        drag("D", 410, 110);
        expect(a.queueUpcoming).toHaveBeenCalledWith(3, 0);
        drag("C", 340, 1000);
        expect(a.moveUpcoming).toHaveBeenLastCalledWith(1, 2);
    });

    it("shows where a drag would drop, and leaves the current song in place", () => {
        queue();
        fireEvent.pointerDown(screen.getByText("B").closest(".queue__item")!, { button: 0, clientY: 280 });
        act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: 420 })));
        expect(screen.getByText("B").closest(".queue__item")).toHaveClass("queue__item--dragging");
        expect(document.querySelector(".queue__drop-indicator")).not.toBeNull();
        act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: 1000 })));
        expect(document.querySelector(".queue__drop-indicator")).not.toBeNull();
        act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
        expect(screen.getByText("A").closest(".queue__item")).not.toHaveClass("queue__item--draggable");
    });

    it("moves upcoming songs without anything queued, and ignores a drop in place", () => {
        const { actions: a } = queue({ priorityEntries: [] });
        // Offsets: A 0, B 66, C 132, D 198.
        drag("B", 70, 180);
        drag("C", 140, 160);
        expect(a.moveUpcoming).toHaveBeenCalledTimes(1);
        expect(a.moveUpcoming).toHaveBeenCalledWith(0, 1);
    });

    it("drops nothing when the queue changed under the drag", () => {
        const { actions: a, rerender } = queue();
        fireEvent.pointerDown(screen.getByText("Queued y").closest(".queue__item")!, { button: 0, clientY: 180 });
        act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY: 110 })));
        // Another song now sits where the dragged one was.
        rerender(<Queue tracks={songs} currentIndex={0} priorityEntries={[entry("w"), entry("z"), entry("y")]} priorityCurrent={null} isLooping={false} isPlaying actions={a} />);
        act(() => void window.dispatchEvent(new MouseEvent("pointerup")));
        expect(a.moveQueued).not.toHaveBeenCalled();
    });

    it("plays the interrupted main song from the end when looping", async () => {
        const { actions: a } = queue({ priorityCurrent: entry("p"), isLooping: true, priorityEntries: [] });
        expect([...document.querySelectorAll(".queue__title")].map(el => el.textContent)).toEqual(["Queued p", "B", "C", "D", "A"]);
        expect(screen.getByText("A").closest(".queue__item")).not.toHaveClass("queue__item--draggable");
        await userEvent.dblClick(screen.getByText("A"));
        expect(a.playMain).toHaveBeenCalledWith(0);
    });
});
