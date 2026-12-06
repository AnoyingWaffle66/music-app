import { ApiError } from "@music/api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSettings } from "../settings";
import { sessionMock } from "../test/session-mock";
import { invokeCalls, onInvoke } from "../test/tauri";
import {
    describeSpotifyError,
    onlineMatch,
    spotifyCancelConnect,
    spotifyConnect,
    spotifyDisconnect,
    spotifyLibrary,
    spotifyOnServer,
    spotifyStatus,
    spotifyTracks,
} from "./spotify-api";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

const server = { host: "h", port: 1, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

beforeEach(() => sessionMock.reset());
afterEach(() => mergeSettings({ server: null }));

describe("on this device", () => {
    it("asks the backend", async () => {
        expect(spotifyOnServer()).toBe(false);
        onInvoke("spotify_status", { connected: false });
        onInvoke("spotify_connect", { id: "me" });
        onInvoke("spotify_cancel_connect", undefined);
        onInvoke("spotify_disconnect", undefined);
        onInvoke("spotify_library", { playlists: [] });
        onInvoke("spotify_tracks", []);
        expect(await spotifyStatus()).toEqual({ connected: false });
        expect(await spotifyConnect("cid")).toEqual({ id: "me" });
        await spotifyCancelConnect();
        await spotifyDisconnect();
        expect(await spotifyLibrary()).toEqual({ playlists: [] });
        expect(await spotifyTracks({ kind: "liked" })).toEqual([]);
        expect(invokeCalls("spotify_connect")).toEqual([{ clientId: "cid" }]);
        expect(invokeCalls("spotify_tracks")).toEqual([{ source: { kind: "liked" } }]);
    });

    it("matches a Spotify track online by its first artist", async () => {
        onInvoke("online_match", null);
        await onlineMatch({ spotifyId: "s", title: "T", artists: ["A", "B"], album: null, durationMs: 1000, isrc: "I", addedAt: null });
        await onlineMatch({ spotifyId: "s", title: "T", artists: [], album: null, durationMs: 0, isrc: null, addedAt: null });
        expect(invokeCalls("online_match")).toEqual([
            { title: "T", artist: "A", isrc: "I", lengthMs: 1000 },
            { title: "T", artist: "", isrc: null, lengthMs: null },
        ]);
    });
});

describe("in server mode", () => {
    beforeEach(() => mergeSettings({ server }));

    it("uses the server's login, authorizing in this device's browser", async () => {
        sessionMock.state.client = {
            spotifyStatus: vi.fn(async () => ({ connected: true })),
            connectSpotify: vi.fn(async () => ({ id: "me" })),
            disconnectSpotify: vi.fn(async () => {}),
            spotifyLibrary: vi.fn(async () => ({ playlists: [1] })),
        };
        onInvoke("spotify_authorize", { code: "c" });
        expect(spotifyOnServer()).toBe(true);
        expect(await spotifyStatus()).toEqual({ connected: true });
        expect(await spotifyConnect("cid")).toEqual({ id: "me" });
        expect(sessionMock.state.client.connectSpotify).toHaveBeenCalledWith({ code: "c" });
        await spotifyDisconnect();
        expect(await spotifyLibrary()).toEqual({ playlists: [1] });
    });

    it("turns server errors into Spotify errors", async () => {
        const withSpotify = Object.assign(new ApiError("spotify", "x"), { spotify: { kind: "notConnected" } });
        sessionMock.state.client = { spotifyStatus: vi.fn().mockRejectedValueOnce(withSpotify).mockRejectedValueOnce(new ApiError("network", "down")).mockRejectedValueOnce(new Error("other")) };
        await expect(spotifyStatus()).rejects.toEqual({ kind: "notConnected" });
        await expect(spotifyStatus()).rejects.toEqual({ kind: "network", message: "down" });
        await expect(spotifyStatus()).rejects.toThrow("other");
    });
});

describe("describeSpotifyError", () => {
    it("explains each kind", () => {
        expect(describeSpotifyError({ kind: "notConnected" })).toBe("Not connected to Spotify.");
        expect(describeSpotifyError({ kind: "cancelled" })).toBe("Login cancelled.");
        expect(describeSpotifyError({ kind: "api", message: "429" })).toBe("429");
        expect(describeSpotifyError("plain")).toBe("plain");
        expect(describeSpotifyError(null)).toBe("null");
    });
});
