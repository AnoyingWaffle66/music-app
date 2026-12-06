import { describe, expect, it } from "vitest";
import { PlaybackProgress } from "./playback";

describe("PlaybackProgress", () => {
    it("starts empty", () => {
        const progress = new PlaybackProgress();
        expect(progress.trackId).toBe("");
        expect(progress.getPosition()).toBe(0);
        expect(progress.getDuration()).toBe(0);
        expect(progress.isPlaying).toBe(false);
    });

    it("keeps the position within the duration", () => {
        const progress = new PlaybackProgress();
        progress.setDuration(120);
        expect(progress.getDuration()).toBe(120);
        progress.setPosition(30);
        expect(progress.getPosition()).toBe(30);
        progress.setPosition(500);
        expect(progress.getPosition()).toBe(120);
    });
});
