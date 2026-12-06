import { describe, expect, it } from "vitest";
import { DEFAULT_IDLE_CARD, type IdleCardSettings } from "../../settings";
import { idleClasses, visualizerLayout } from "./idle-classes";

const card = (fields: Partial<IdleCardSettings> = {}) => ({ ...DEFAULT_IDLE_CARD, ...fields });
const noViz = { enabled: false, size: "medium" as const };
const viz = (size: "small" | "medium" | "large") => ({ enabled: true, size });
const allHidden = card({ hideCover: true, hideTitle: true, hideArtist: true, hideSource: true });

describe("visualizerLayout", () => {
    it("is full when large, a ring for radial and a band otherwise", () => {
        expect(visualizerLayout("bars", "large")).toBe("full");
        expect(visualizerLayout("radial", "medium")).toBe("ring");
        expect(visualizerLayout("wave", "small")).toBe("band");
    });
});

describe("idleClasses", () => {
    it("adds nothing when not idle", () => {
        expect(idleClasses(false, card({ hideCard: true }), viz("large"), "bars")).toEqual({
            page: "",
            card: "",
            cardHidden: false,
            inlineMeta: null,
            square: false,
            bounce: false,
            visualizer: null,
        });
    });

    it("positions the usual card and keeps the background options", () => {
        const result = idleClasses(true, card({ position: "bottom-left", unblurBackground: true, undimBackground: true }), noViz, "bars");
        expect(result.page).toBe(" player-page--idle player-page--pos-bottom-left player-page--unblur player-page--undim");
        expect(result.card).toBe(" ");
        expect(result).toMatchObject({ cardHidden: false, square: false, bounce: false, visualizer: null });
    });

    it("bounces the card, collapsing the text to one line without a cover", () => {
        const result = idleClasses(true, card({ bounce: true, hideCover: true, hideArtist: true }), noViz, "bars");
        expect(result.page).toContain("player-page--bounce");
        expect(result.page).not.toContain("--pos-");
        expect(result.inlineMeta).toEqual({ title: true, artist: false, source: true });
        expect(result.card).toBe(" player--no-cover player--no-artist player--inline-meta");
        expect(result.bounce).toBe(true);
    });

    it("hides a card with nothing left to show", () => {
        const empty = idleClasses(true, card({ ...allHidden, hideControls: true, hideProgress: true, bounce: true }), noViz, "bars");
        expect(empty).toMatchObject({ cardHidden: true, bounce: false, inlineMeta: null });
        expect(empty.page).toContain("player-page--card-hidden");
        expect(empty.card).toContain("player--no-track");
        expect(idleClasses(true, allHidden, noViz, "bars").cardHidden).toBe(false);
        expect(idleClasses(true, card({ hideCard: true }), noViz, "bars").cardHidden).toBe(true);
    });

    it("puts a square card inside the radial ring, without controls", () => {
        const result = idleClasses(true, card({ bounce: true, hideCover: true, unblurBackground: true }), viz("medium"), "radial");
        expect(result).toMatchObject({ square: true, bounce: false, inlineMeta: null, visualizer: { style: "radial", size: "medium", layout: "ring" } });
        expect(result.page).toBe(" player-page--idle player-page--pos-center player-page--viz-ring");
        expect(result.card).toBe(" player--square player--no-cover player--no-controls player--no-progress");
    });

    it("leaves no room for the card beside a large visualizer", () => {
        const result = idleClasses(true, card(), viz("large"), "bars");
        expect(result.cardHidden).toBe(true);
        expect(result.page).toContain("player-page--viz-full");
        expect(idleClasses(true, card(), viz("small"), "wave").page).toContain("player-page--viz-band");
    });
});
