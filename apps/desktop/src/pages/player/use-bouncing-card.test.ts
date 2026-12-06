import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BounceSpeed } from "../../settings";
import { useBouncingCard } from "./use-bouncing-card";

/** An element with fixed layout sizes and a screen rect. */
function box(width: number, height: number, rect: Partial<DOMRect>) {
    const el = document.createElement("div");
    Object.defineProperty(el, "offsetWidth", { value: width, configurable: true });
    Object.defineProperty(el, "offsetHeight", { value: height, configurable: true });
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width, height, ...rect }) as DOMRect;
    return el;
}

let frames: Map<number, FrameRequestCallback>;
let nextId = 0;
/** Runs the pending animation frame at time `now` (ms). */
const step = (now: number) => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach(cb => cb(now));
};

beforeEach(() => {
    frames = new Map();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.set(++nextId, cb), nextId));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    // Launch at 45° into the bottom-right quadrant, then pick colors from the start.
    vi.spyOn(Math, "random").mockReturnValueOnce(0.5).mockReturnValueOnce(0).mockReturnValue(0);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const diagonal = (pxPerSecond: number) => pxPerSecond * Math.SQRT1_2 * 0.1;

function bounce(card: HTMLElement, { stage = box(1000, 500, { width: 1000 }), active = true, speed = "medium" as BounceSpeed } = {}) {
    const stageRef = { current: stage };
    const cardRef = { current: card };
    const hook = renderHook(props => useBouncingCard(stageRef, cardRef, props.active, props.speed), { initialProps: { active, speed } });
    return { ...hook, // jsdom drops a zero y from the shorthand.
        position: () => {
            const [x, y = "0"] = card.style.translate.split(" ");
            return [parseFloat(x), parseFloat(y)];
        },
    };
}

describe("useBouncingCard", () => {
    it("does nothing while inactive", () => {
        const card = box(100, 100, { left: 10, top: 10 });
        bounce(card, { active: false });
        expect(card.style.translate).toBe("");
        expect(frames.size).toBe(0);
    });

    it("does nothing without its elements", () => {
        const stageRef = { current: null };
        renderHook(() => useBouncingCard(stageRef, { current: box(1, 1, {}) }, true, "slow"));
        expect(frames.size).toBe(0);
    });

    it("starts where the card is, in the stage's own pixels, and moves at the chosen speed", () => {
        // The Settings preview draws the stage at half size.
        const stage = box(1000, 500, { left: 20, top: 10, width: 500 });
        const card = box(100, 100, { left: 70, top: 35 });
        const { position } = bounce(card, { stage });
        expect(card.style.left).toBe("0px");
        expect(card.style.top).toBe("0px");
        expect(position()).toEqual([100, 50]);
        step(0);
        expect(position()).toEqual([100, 50]);
        // A long gap counts as a tenth of a second.
        step(5000);
        expect(position()[0]).toBeCloseTo(100 + diagonal(130));
        expect(position()[1]).toBeCloseTo(50 + diagonal(130));
    });

    it("keeps its direction when the speed changes", () => {
        const card = box(100, 100, { left: 100, top: 100 });
        const { position, rerender } = bounce(card);
        step(0);
        rerender({ active: true, speed: "fast" });
        step(100);
        expect(position()[0]).toBeCloseTo(100 + diagonal(220));
        expect(frames.size).toBe(1);
    });

    it("reflects off a wall in a new border color each time", () => {
        // 5px from the right wall (stage 1000 − card 100 = 900).
        const card = box(100, 100, { left: 895, top: 100 });
        const { position } = bounce(card);
        step(0);
        step(100);
        const hit = 900 - (895 + diagonal(130) - 900);
        expect(position()[0]).toBeCloseTo(hit);
        expect(card.style.getPropertyValue("--bounce-border")).toBe("#ff4d4d");
        expect(card.dataset.rainbow).toBeUndefined();
        // Now heading left; walk it back to the left wall.
        for (let t = 200; t < 20000; t += 100) {
            step(t);
            if (card.style.getPropertyValue("--bounce-border") !== "#ff4d4d") break;
        }
        // The next hit never repeats the color it already has.
        expect(card.style.getPropertyValue("--bounce-border")).toBe("#ff9f1a");
    });

    it("cycles the rainbow for ten seconds after a corner", () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const card = box(100, 100, { left: 895, top: 395 });
        bounce(card);
        step(0);
        step(100);
        expect(card.dataset.rainbow).toBe("");
        vi.advanceTimersByTime(9_999);
        expect(card.dataset.rainbow).toBe("");
        vi.advanceTimersByTime(1);
        expect(card.dataset.rainbow).toBeUndefined();
        vi.useRealTimers();
    });

    it("counts a wall hit close to the other wall as a corner", () => {
        // Hits the right wall while 3px off the bottom one.
        const card = box(100, 100, { left: 895, top: 390 });
        bounce(card);
        step(0);
        step(100);
        expect(card.dataset.rainbow).toBe("");
    });

    it("also counts a floor hit close to a side wall", () => {
        // Hits the bottom wall while still within 6px of the left one.
        const card = box(100, 100, { left: 0, top: 398 });
        bounce(card);
        step(0);
        step(40);
        expect(card.dataset.rainbow).toBe("");
    });

    it("stays put along an axis with no room, and inside a tiny stage", () => {
        const stage = box(103, 50, { width: 103 });
        const card = box(100, 100, { left: 0, top: 0 });
        const { position } = bounce(card, { stage });
        step(0);
        step(100);
        // A 9px step in a 3px range reflects past the near end and is clamped.
        expect(position()).toEqual([0, 0]);
        // No hits count along the axis without room.
        expect(card.style.getPropertyValue("--bounce-border")).toBe("#ff4d4d");
    });

    it("treats a stage with no layout width as unscaled", () => {
        const stage = box(0, 500, { width: 300 });
        const card = box(100, 100, { left: 40, top: 30 });
        const { position } = bounce(card, { stage });
        expect(position()).toEqual([40, 30]);
    });

    it("hands the card back to CSS when it stops", () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const card = box(100, 100, { left: 895, top: 395 });
        const { rerender } = bounce(card);
        step(0);
        step(100);
        rerender({ active: false, speed: "medium" });
        expect(frames.size).toBe(0);
        expect(card.getAttribute("style")).toBe("");
        expect(card.dataset.rainbow).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
    });
});
