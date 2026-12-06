import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings } from "../settings";
import { flush, resetStore } from "../test/fixtures";
import { onInvoke } from "../test/tauri";
import {
    cancelSpotifyConnect,
    connectSpotify,
    disconnectSpotify,
    loadSpotifyLibrary,
    refreshSpotifyStatus,
    resetSpotifySession,
    setClientId,
    useSpotifySession,
} from "./spotify-session";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

const state = () => useSpotifySession.getState();
const user = { id: "me", displayName: "Me" };

beforeEach(() => {
    resetStore(useSpotifySession);
    onInvoke("spotify_status", { connected: true, user, clientId: "saved" });
    onInvoke("spotify_library", { playlists: [] });
});

describe("refreshSpotifyStatus", () => {
    it("shows the login and loads the library once", async () => {
        await refreshSpotifyStatus();
        expect(state()).toMatchObject({ phase: "connected", user, clientId: "saved" });
        await vi.waitFor(() => expect(state().library).toEqual({ playlists: [] }));
        expect(state().loadingLibrary).toBe(false);
    });

    it("keeps a typed client id, and handles being logged out or failing", async () => {
        useSpotifySession.setState({ clientId: "typed" });
        onInvoke("spotify_status", { connected: false, user: null, clientId: null });
        await refreshSpotifyStatus();
        expect(state()).toMatchObject({ phase: "disconnected", clientId: "typed", library: null });
        useSpotifySession.setState({ clientId: "" });
        await refreshSpotifyStatus();
        expect(state().clientId).toBe("");
        onInvoke("spotify_status", () => Promise.reject({ kind: "network", message: "down" }));
        await refreshSpotifyStatus();
        expect(state()).toMatchObject({ phase: "disconnected", error: "down" });
    });

    it("waits out a login in progress", async () => {
        useSpotifySession.setState({ phase: "connecting" });
        await refreshSpotifyStatus();
        expect(state().phase).toBe("connecting");
    });
});

describe("connecting", () => {
    it("logs in and loads the library", async () => {
        setClientId("  cid  ");
        expect(loadSettings().spotifyClientId).toBe("cid");
        onInvoke("spotify_connect", (args: { clientId: string }) => ({ ...user, id: args.clientId }));
        const connecting = connectSpotify();
        expect(state().phase).toBe("connecting");
        await connecting;
        expect(state()).toMatchObject({ phase: "connected", user: { id: "cid" } });
        await vi.waitFor(() => expect(state().library).not.toBeNull());
        setClientId(" ");
        expect(loadSettings().spotifyClientId).toBeNull();
    });

    it("shows a failed login but not a cancelled one", async () => {
        onInvoke("spotify_connect", () => Promise.reject({ kind: "api", message: "bad client" }));
        await connectSpotify();
        expect(state()).toMatchObject({ phase: "disconnected", error: "bad client" });
        onInvoke("spotify_connect", () => Promise.reject({ kind: "cancelled" }));
        await connectSpotify();
        expect(state().error).toBeNull();
        onInvoke("spotify_connect", () => Promise.reject("boom"));
        await connectSpotify();
        expect(state().error).toBe("boom");
    });

    it("cancels a login waiting in the browser", async () => {
        const cancel = vi.fn();
        onInvoke("spotify_cancel_connect", cancel);
        cancelSpotifyConnect();
        expect(cancel).toHaveBeenCalled();
    });
});

describe("disconnecting and resetting", () => {
    it("forgets the login even when logging out fails", async () => {
        useSpotifySession.setState({ phase: "connected", user, library: { playlists: [] } as never });
        onInvoke("spotify_disconnect", () => Promise.reject("x"));
        await disconnectSpotify();
        expect(state()).toMatchObject({ phase: "disconnected", user: null, library: null });
    });

    it("checks again without loading the library", async () => {
        useSpotifySession.setState({ phase: "connected", error: "old" });
        resetSpotifySession();
        expect(state()).toMatchObject({ phase: "unknown", error: null });
        await flush();
        expect(state().phase).toBe("connected");
        expect(state().library).toBeNull();
    });
});

describe("loadSpotifyLibrary", () => {
    it("shows an error and re-checks the login", async () => {
        onInvoke("spotify_library", () => Promise.reject({ kind: "notConnected" }));
        onInvoke("spotify_status", { connected: false, user: null, clientId: null });
        await loadSpotifyLibrary();
        expect(state()).toMatchObject({ error: "Not connected to Spotify.", loadingLibrary: false });
        await vi.waitFor(() => expect(state().phase).toBe("disconnected"));
    });
});
