import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRowDrag } from "./use-row-drag";

/** Rows 40px tall in a list at the top of a 400px-tall viewport. */
function List({ onDrop, slotAt, onDropSlot }: { onDrop: (from: number, to: number) => void; slotAt?: (y: number, from: number) => number; onDropSlot?: (from: number, slot: number) => void }) {
    const listRef = useRef<HTMLDivElement>(null);
    const { drag, startDrag } = useRowDrag({ listRef, rowCount: 5, rowHeight: 40, onDrop, slotAt, onDropSlot });
    return (
        <div ref={listRef} data-testid="list">
            {[0, 1, 2, 3, 4].map(i => (
                <div key={i} data-testid={`row${i}`} onPointerDown={e => startDrag(i, e)}>
                    row {i}
                    <button>btn {i}</button>
                </div>
            ))}
            <span data-testid="drag">{drag ? `${drag.from}->${drag.slot}` : "none"}</span>
        </div>
    );
}

const frames: FrameRequestCallback[] = [];
beforeEach(() => {
    frames.length = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 400, left: 0, right: 100, width: 100, height: 400, x: 0, y: 0, toJSON() {} } as DOMRect);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const move = (clientY: number) => act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientY })));
const up = () => act(() => void window.dispatchEvent(new MouseEvent("pointerup")));
const runFrame = () => act(() => frames.shift()?.(0));

describe("useRowDrag", () => {
    it("drags a row past the threshold and drops it at the new place", () => {
        const onDrop = vi.fn();
        render(<List onDrop={onDrop} />);
        fireEvent.pointerDown(screen.getByTestId("row0"), { button: 0, clientY: 20 });
        move(22);
        expect(screen.getByTestId("drag")).toHaveTextContent("none");
        move(100);
        expect(screen.getByTestId("drag")).toHaveTextContent("0->3");
        expect(document.body).toHaveClass("is-dragging-row");
        move(110);
        move(1000);
        expect(screen.getByTestId("drag")).toHaveTextContent("0->5");
        up();
        expect(onDrop).toHaveBeenCalledWith(0, 4);
        expect(document.body).not.toHaveClass("is-dragging-row");
        expect(screen.getByTestId("drag")).toHaveTextContent("none");
    });

    it("drops upward, and ignores a drop in place or a plain click", () => {
        const onDrop = vi.fn();
        render(<List onDrop={onDrop} />);
        fireEvent.pointerDown(screen.getByTestId("row3"), { button: 0, clientY: 140 });
        move(-50);
        up();
        expect(onDrop).toHaveBeenCalledWith(3, 0);
        fireEvent.pointerDown(screen.getByTestId("row2"), { button: 0, clientY: 100 });
        move(110);
        up();
        fireEvent.pointerDown(screen.getByTestId("row2"), { button: 0, clientY: 100 });
        up();
        expect(onDrop).toHaveBeenCalledTimes(1);
    });

    it("ignores right-clicks and presses on buttons", () => {
        render(<List onDrop={() => {}} />);
        fireEvent.pointerDown(screen.getByTestId("row1"), { button: 2, clientY: 60 });
        fireEvent.pointerDown(screen.getByText("btn 1"), { button: 0, clientY: 60 });
        move(200);
        expect(screen.getByTestId("drag")).toHaveTextContent("none");
    });

    it("cancels with Escape or a cancelled pointer", () => {
        const onDrop = vi.fn();
        render(<List onDrop={onDrop} />);
        fireEvent.pointerDown(screen.getByTestId("row0"), { button: 0, clientY: 20 });
        move(200);
        act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" })));
        act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
        expect(screen.getByTestId("drag")).toHaveTextContent("none");
        fireEvent.pointerDown(screen.getByTestId("row0"), { button: 0, clientY: 20 });
        move(200);
        act(() => void window.dispatchEvent(new MouseEvent("pointercancel")));
        up();
        expect(onDrop).not.toHaveBeenCalled();
    });

    it("scrolls near the edges", () => {
        render(<List onDrop={() => {}} />);
        const list = screen.getByTestId("list");
        fireEvent.pointerDown(screen.getByTestId("row2"), { button: 0, clientY: 100 });
        move(390);
        runFrame();
        expect(list.scrollTop).toBeGreaterThan(0);
        list.scrollTop = 50;
        move(10);
        runFrame();
        expect(list.scrollTop).toBeLessThan(50);
        move(200);
        runFrame();
        up();
    });

    it("lets the list work out slots itself", () => {
        const onDropSlot = vi.fn();
        const slotAt = vi.fn(() => 2);
        render(<List onDrop={() => {}} slotAt={slotAt} onDropSlot={onDropSlot} />);
        fireEvent.pointerDown(screen.getByTestId("row2"), { button: 0, clientY: 100 });
        move(150);
        up();
        expect(onDropSlot).toHaveBeenCalledWith(2, 2);
        fireEvent.pointerDown(screen.getByTestId("row2"), { button: 0, clientY: 100 });
        move(150);
        act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
        expect(onDropSlot).toHaveBeenCalledTimes(1);
    });

    it("stops listening when the list goes away mid-drag", () => {
        const { unmount } = render(<List onDrop={() => {}} />);
        fireEvent.pointerDown(screen.getByTestId("row0"), { button: 0, clientY: 20 });
        move(200);
        unmount();
        expect(document.body).not.toHaveClass("is-dragging-row");
    });
});
