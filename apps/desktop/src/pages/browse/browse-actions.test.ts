import { describe, expect, it, vi } from "vitest";
import { namedSource, playMenuItems } from "./browse-actions";
import { track } from "../../test/fixtures";

describe("playMenuItems", () => {
    it("plays, shuffles or queues the tracks under the album's name", () => {
        const actions = { playTracks: vi.fn(), playShuffled: vi.fn(), addToQueue: vi.fn() };
        const tracks = [track(), track()];
        const [play, shuffle, queue] = playMenuItems("Discovery", tracks, actions);
        expect([play.disabled, shuffle.disabled, queue.disabled]).toEqual([false, false, false]);
        play.onSelect();
        shuffle.onSelect();
        queue.onSelect();
        expect(actions.playTracks).toHaveBeenCalledWith(namedSource("Discovery"), tracks, 0);
        expect(actions.playShuffled).toHaveBeenCalledWith({ kind: "search", name: "Discovery" }, tracks);
        expect(actions.addToQueue.mock.calls.map(([t]) => t)).toEqual(tracks);
    });

    it("disables everything for an empty list", () => {
        const items = playMenuItems("x", [], { playTracks: vi.fn(), playShuffled: vi.fn(), addToQueue: vi.fn() });
        expect(items.every(item => item.disabled)).toBe(true);
    });
});
