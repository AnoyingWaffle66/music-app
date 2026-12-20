import { describe, expect, it } from "vitest";
import { activeLineIndex, parseLrc } from "./lrc";

describe("parseLrc", () => {
    it("reads timed lines, skipping ID tags", () => {
        const lrc = "﻿[ar:Band]\n[ti:Song]\n[00:01.50] First\r\n[00:04.25]Second\n[01:02.123] Third\n[00:07] \n";
        expect(parseLrc(lrc)).toEqual({
            synced: true,
            lines: [
                { time: 1.5, text: "First" },
                { time: 4.25, text: "Second" },
                { time: 7, text: "" },
                { time: 62.123, text: "Third" },
            ],
        });
    });

    it("repeats a line for each of its stamps, in time order", () => {
        const parsed = parseLrc("[00:10.00][00:30.00]Chorus\n[00:20.00]Verse");
        expect(parsed.lines).toEqual([
            { time: 10, text: "Chorus" },
            { time: 20, text: "Verse" },
            { time: 30, text: "Chorus" },
        ]);
    });

    it("applies the offset and drops word timing", () => {
        const parsed = parseLrc("[offset:+500]\n[00:01.00]<00:01.00>Hel<00:01.40>lo\n[00:00.20]Early");
        expect(parsed.lines).toEqual([
            { time: 0, text: "Early" },
            { time: 0.5, text: "Hello" },
        ]);
    });

    it("treats text without stamps as plain lyrics", () => {
        expect(parseLrc("\n[ar:Band]\nVerse one\n\nVerse two\n\n")).toEqual({
            synced: false,
            lines: ["Verse one", "", "Verse two"],
        });
    });
});

describe("activeLineIndex", () => {
    const lines = [
        { time: 1, text: "a" },
        { time: 5, text: "b" },
        { time: 9, text: "c" },
    ];

    it("is the last line that has started", () => {
        expect(activeLineIndex(lines, 0)).toBe(-1);
        expect(activeLineIndex(lines, 1)).toBe(0);
        expect(activeLineIndex(lines, 4.99)).toBe(0);
        expect(activeLineIndex(lines, 5)).toBe(1);
        expect(activeLineIndex(lines, 500)).toBe(2);
        expect(activeLineIndex([], 3)).toBe(-1);
    });
});
