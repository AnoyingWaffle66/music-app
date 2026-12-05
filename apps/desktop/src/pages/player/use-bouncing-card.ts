import { useLayoutEffect, useRef, type RefObject } from "react";

import type { BounceSpeed } from "../../settings";

/** Pixels per second along the launch vector. */
const SPEED_PX: Record<BounceSpeed, number> = {
    slow: 70,
    medium: 130,
    fast: 220,
};

/** Launch angles stay this far from either axis so the card crosses both. */
const MIN_ANGLE = (20 * Math.PI) / 180;
const MAX_ANGLE = (70 * Math.PI) / 180;

/** Longest step one frame may take, so a throttled window doesn't jump. */
const MAX_DT = 0.1;

/** A wall hit counts as a corner when the other axis is this close to its wall. */
const CORNER_TOLERANCE = 6;

/** How long the border cycles through the rainbow after a corner hit. */
const RAINBOW_MS = 10_000;

/** Border colors for wall hits; each hit picks a different one. */
const BORDER_COLORS = [
    "#ff4d4d",
    "#ff9f1a",
    "#ffe14d",
    "#4dff88",
    "#4dd2ff",
    "#5b6cff",
    "#c34dff",
    "#ff4dc4",
];

/** A random launch vector: speed in a random direction away from the axes. */
function launchVector(speed: number): { vx: number; vy: number } {
    const angle = MIN_ANGLE + Math.random() * (MAX_ANGLE - MIN_ANGLE);
    const quadrant = Math.floor(Math.random() * 4) * (Math.PI / 2);

    return {
        vx: Math.cos(angle + quadrant) * speed,
        vy: Math.sin(angle + quadrant) * speed,
    };
}

/**
 * Moves one coordinate by `step` within [0, max], reflecting off either end.
 * Returns the new coordinate, the new velocity sign, and whether it hit a wall.
 */
function advance(pos: number, velocity: number, step: number, max: number) {
    if (max <= 0) return { pos: 0, velocity, hit: false };

    let next = pos + step;
    let hit = false;

    if (next < 0) {
        next = -next;
        velocity = Math.abs(velocity);
        hit = true;
    } else if (next > max) {
        next = 2 * max - next;
        velocity = -Math.abs(velocity);
        hit = true;
    }

    // A step longer than the whole range (a tiny stage) still stays inside.
    return { pos: Math.min(Math.max(next, 0), max), velocity, hit };
}

const nearWall = (pos: number, max: number) =>
    pos <= CORNER_TOLERANCE || pos >= max - CORNER_TOLERANCE;

/**
 * Bounces the idle "Now Playing" card around its stage like a DVD logo. When
 * it starts, the card is launched from wherever it is in a random direction;
 * from then on its path follows from reflecting off the stage's edges, using
 * the live sizes of the stage and card so resizes and card changes apply at
 * once. Each wall hit recolors the border; a corner hit makes it cycle through
 * the rainbow for a while.
 *
 * Writes straight to the card's inline style each frame (no re-renders) and
 * removes it all when it stops, so the CSS transitions take the card back to
 * its usual spot.
 */
export function useBouncingCard(
    stageRef: RefObject<HTMLElement | null>,
    cardRef: RefObject<HTMLElement | null>,
    active: boolean,
    speed: BounceSpeed
): void {
    // Read each frame, so changing the speed doesn't relaunch the card.
    const speedRef = useRef(speed);
    speedRef.current = speed;

    useLayoutEffect(() => {
        const stage = stageRef.current;
        const card = cardRef.current;

        if (!active || !stage || !card) return;
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

        // Start where the card is now. The Settings preview is scaled down, so
        // convert from screen pixels to the stage's own layout pixels.
        const stageRect = stage.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const scale = stage.offsetWidth > 0 ? stageRect.width / stage.offsetWidth : 1;

        let x = (cardRect.left - stageRect.left) / (scale || 1);
        let y = (cardRect.top - stageRect.top) / (scale || 1);
        let { vx, vy } = launchVector(SPEED_PX[speedRef.current]);
        let colorIndex = -1;
        let last: number | null = null;
        let frame = 0;
        let rainbowTimer: ReturnType<typeof setTimeout> | undefined;

        const place = () => {
            card.style.left = "0";
            card.style.top = "0";
            card.style.translate = `${x}px ${y}px`;
        };

        const recolor = () => {
            let next = Math.floor(Math.random() * (BORDER_COLORS.length - 1));
            if (next >= colorIndex && colorIndex >= 0) next++;

            colorIndex = next;
            card.style.setProperty("--bounce-border", BORDER_COLORS[next]);
        };

        const startRainbow = () => {
            card.dataset.rainbow = "";
            clearTimeout(rainbowTimer);
            rainbowTimer = setTimeout(() => delete card.dataset.rainbow, RAINBOW_MS);
        };

        const tick = (now: number) => {
            const dt = last === null ? 0 : Math.min((now - last) / 1000, MAX_DT);
            last = now;

            // Keep the direction, at the current speed setting.
            const ratio = SPEED_PX[speedRef.current] / Math.hypot(vx, vy);
            vx *= ratio;
            vy *= ratio;

            const maxX = Math.max(stage.offsetWidth - card.offsetWidth, 0);
            const maxY = Math.max(stage.offsetHeight - card.offsetHeight, 0);

            const nextX = advance(x, vx, vx * dt, maxX);
            const nextY = advance(y, vy, vy * dt, maxY);

            x = nextX.pos;
            y = nextY.pos;
            vx = nextX.velocity;
            vy = nextY.velocity;

            if (nextX.hit || nextY.hit) {
                recolor();

                const corner =
                    (nextX.hit && nextY.hit) ||
                    (nextX.hit && maxY > 0 && nearWall(y, maxY)) ||
                    (nextY.hit && maxX > 0 && nearWall(x, maxX));

                if (corner) startRainbow();
            }

            place();
            frame = requestAnimationFrame(tick);
        };

        place();
        frame = requestAnimationFrame(tick);

        return () => {
            cancelAnimationFrame(frame);
            clearTimeout(rainbowTimer);
            card.style.removeProperty("left");
            card.style.removeProperty("top");
            card.style.removeProperty("translate");
            card.style.removeProperty("--bounce-border");
            delete card.dataset.rainbow;
        };
    }, [active, stageRef, cardRef]);
}
