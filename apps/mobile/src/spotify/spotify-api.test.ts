const mockClient = {
    spotifyStatus: jest.fn(async () => ({ connected: true, onServer: true })),
    connectSpotify: jest.fn(async (_grant: unknown) => ({ id: "u", name: "Server user" })),
    disconnectSpotify: jest.fn(async () => {}),
    spotifyLibrary: jest.fn(async () => ({ likedCount: 1, playlists: [] })),
};
jest.mock("../server/session", () => ({ serverClient: jest.fn(async () => mockClient) }));
const mockMatch = jest.fn(async (..._args: unknown[]) => null);
jest.mock("../online/local-online", () => ({ onlineMatch: (...args: unknown[]) => mockMatch(...args) }));

import { ApiError } from "@music/api-client";
import type { SpotifyTrack } from "@music/shared-types";
import { core } from "../../test/fake-native";
import { serverClient } from "../server/session";
import { updateSettings } from "../settings";
import * as api from "./spotify-api";

const SERVER = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

beforeEach(() => {
    jest.clearAllMocks();
    updateSettings({ server: null });
});

describe("without a server", () => {
    it("runs everything on the phone", async () => {
        core.handle("spotifyStatus", () => ({ connected: false }));
        core.handle("spotifyConnect", ({ clientId }) => ({ id: clientId, name: "Me" }));
        core.handle("spotifyDisconnect", () => null);
        core.handle("spotifyLibrary", () => ({ likedCount: 2, playlists: [] }));
        core.handle("spotifyTracks", ({ source }) => [{ spotifyId: JSON.stringify(source) }]);
        core.handle("spotifyCancelConnect", () => null);

        expect(api.spotifyOnServer()).toBe(false);
        await expect(api.spotifyStatus()).resolves.toEqual({ connected: false });
        await expect(api.spotifyConnect("client")).resolves.toEqual({ id: "client", name: "Me" });
        await expect(api.spotifyDisconnect()).resolves.toBeNull();
        await expect(api.spotifyLibrary()).resolves.toEqual({ likedCount: 2, playlists: [] });
        await expect(api.spotifyTracks({ kind: "liked" })).resolves.toEqual([{ spotifyId: '{"kind":"liked"}' }]);
        await expect(api.spotifyCancelConnect()).resolves.toBeNull();
        expect(serverClient).not.toHaveBeenCalled();
    });

    it("passes on music-core's Spotify errors as they are", async () => {
        core.handle("spotifyStatus", () => {
            throw { kind: "auth", message: "Token expired" };
        });
        await expect(api.spotifyStatus()).rejects.toEqual({ kind: "auth", message: "Token expired" });
        core.handle("spotifyStatus", () => {
            throw "plain";
        });
        await expect(api.spotifyStatus()).rejects.toEqual({ kind: "network", message: "plain" });
    });
});

describe("with a server", () => {
    beforeEach(() => updateSettings({ server: SERVER }));

    it("asks the server, logging in on the phone and handing the login over", async () => {
        core.handle("spotifyAuthorize", ({ clientId }) => ({ clientId, refreshToken: "r" }));
        expect(api.spotifyOnServer()).toBe(true);
        await expect(api.spotifyStatus()).resolves.toEqual({ connected: true, onServer: true });
        await expect(api.spotifyConnect("client")).resolves.toEqual({ id: "u", name: "Server user" });
        expect(mockClient.connectSpotify).toHaveBeenCalledWith({ clientId: "client", refreshToken: "r" });
        await api.spotifyDisconnect();
        expect(mockClient.disconnectSpotify).toHaveBeenCalled();
        await expect(api.spotifyLibrary()).resolves.toEqual({ likedCount: 1, playlists: [] });
    });

    it("turns the server's errors into Spotify errors", async () => {
        const spotify = { kind: "forbidden", message: "Not allowed" };
        mockClient.spotifyStatus.mockRejectedValueOnce(
            new ApiError("spotify", "Not allowed", undefined, 403, undefined, spotify as never),
        );
        await expect(api.spotifyStatus()).rejects.toEqual(spotify);
        mockClient.spotifyStatus.mockRejectedValueOnce(new ApiError("network", "Offline"));
        await expect(api.spotifyStatus()).rejects.toEqual({ kind: "network", message: "Offline" });
        (serverClient as jest.Mock).mockRejectedValueOnce(new Error("Not connected"));
        await expect(api.spotifyLibrary()).rejects.toEqual({ kind: "network", message: "Not connected" });
    });
});

it("matches a Spotify song online by its first artist, ISRC and length", async () => {
    const track = { title: "T", artists: ["A", "B"], isrc: "I", durationMs: 1000 } as SpotifyTrack;
    await api.onlineMatch(track);
    expect(mockMatch).toHaveBeenLastCalledWith("T", "A", "I", 1000);
    await api.onlineMatch({ title: "T", artists: [], isrc: null, durationMs: 0 } as never);
    expect(mockMatch).toHaveBeenLastCalledWith("T", "", null, null);
    await api.onlineMatch({ title: "T", artists: [], durationMs: 0 } as never);
    expect(mockMatch).toHaveBeenLastCalledWith("T", "", null, null);
});

it("describes Spotify errors", () => {
    expect(api.describeSpotifyError({ kind: "notConnected" })).toBe("Not connected to Spotify.");
    expect(api.describeSpotifyError({ kind: "cancelled" })).toBe("Login cancelled.");
    expect(api.describeSpotifyError({ kind: "auth", message: "Expired" })).toBe("Expired");
    expect(api.describeSpotifyError({ kind: "api", message: "" })).toBe("api");
    expect(api.describeSpotifyError(new Error("boom"))).toBe("boom");
    expect(api.describeSpotifyError("plain")).toBe("plain");
    expect(api.describeSpotifyError(null)).toBe("null");
});

it("keeps the redirect and dashboard addresses the desktop uses", () => {
    expect(api.SPOTIFY_REDIRECT_URI).toBe("http://127.0.0.1:43821/callback");
    expect(api.SPOTIFY_DASHBOARD_URL).toBe("https://developer.spotify.com/dashboard");
});
