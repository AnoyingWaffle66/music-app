import { describe, expect, it } from "vitest";
import { formatDuration, formatTotalDuration, pluralize } from "./format";

describe("formatDuration", () => {
    it.each([
        [0, "0:00"],
        [5.9, "0:05"],
        [65, "1:05"],
        [3599, "59:59"],
        [3600, "1:00:00"],
        [3725, "1:02:05"],
        [-4, "0:00"],
        [NaN, "0:00"],
        [Infinity, "0:00"],
    ])("%s → %s", (seconds, text) => {
        expect(formatDuration(seconds)).toBe(text);
    });
});

describe("formatTotalDuration", () => {
    it("describes minutes and hours", () => {
        expect(formatTotalDuration(34 * 60 + 10)).toBe("34 min");
        expect(formatTotalDuration(72 * 60)).toBe("1 hr 12 min");
    });
});

describe("pluralize", () => {
    it("picks the form by count", () => {
        expect(pluralize(1, "song")).toBe("1 song");
        expect(pluralize(2, "song")).toBe("2 songs");
        expect(pluralize(0, "entry", "entries")).toBe("0 entries");
        expect(pluralize(1234, "song")).toBe(`${(1234).toLocaleString()} songs`);
    });
});
