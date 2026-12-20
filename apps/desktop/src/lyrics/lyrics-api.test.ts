import { ApiError } from "@music/api-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionMock } from "../test/session-mock";
import { track } from "../test/fixtures";
import { invokeCalls, onInvoke } from "../test/tauri";
import { fetchLyrics } from "./lyrics-api";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

beforeEach(() => sessionMock.reset());

describe("fetchLyrics", () => {
    it("asks this app about songs on this computer", async () => {
        const song = track({ id: "a" });
        onInvoke("track_lyrics", { status: "found", lrc: "[00:01.00] hi" });

        expect(await fetchLyrics(song)).toEqual({ status: "found", lrc: "[00:01.00] hi" });
        await fetchLyrics(song, true);
        expect(invokeCalls("track_lyrics")).toEqual([
            { track: song, refresh: false },
            { track: song, refresh: true },
        ]);
    });

    it("asks the server about its songs", async () => {
        const trackLyrics = vi.fn(async () => ({ status: "none" }));
        sessionMock.state.connected = true;
        sessionMock.state.client = { trackLyrics };

        const song = track({ id: "s1", uri: "musicserver:s1.m4a" });
        expect(await fetchLyrics(song, true)).toEqual({ status: "none" });
        expect(trackLyrics).toHaveBeenCalledWith("s1", true);
        expect(invokeCalls("track_lyrics")).toHaveLength(0);
    });

    it("says to update a server that doesn't know about lyrics", async () => {
        sessionMock.state.connected = true;
        sessionMock.state.client = {
            trackLyrics: vi.fn(async () => {
                throw new ApiError("badResponse", "That address answered, but it isn't a music server.", undefined, 404);
            }),
        };

        await expect(fetchLyrics(track({ id: "s1", uri: "musicserver:s1.m4a" }))).rejects.toEqual({
            kind: "other",
            message: "Update the server to see lyrics for its songs.",
        });
    });

    it("turns server errors into online errors", async () => {
        sessionMock.state.connected = true;
        sessionMock.state.client = {
            trackLyrics: vi.fn(async () => {
                throw new ApiError("online", "LRCLIB is busy.", undefined, 502, { kind: "busy", message: "LRCLIB is busy." });
            }),
        };

        await expect(fetchLyrics(track({ id: "s1", uri: "musicserver:s1.m4a" }))).rejects.toEqual({
            kind: "busy",
            message: "LRCLIB is busy.",
        });
    });
});
