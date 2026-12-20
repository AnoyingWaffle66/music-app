import { ApiError } from "@music/api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeServerFetch, httpError, libraryStatus, networkError, serverInfo } from "../test/fetch";
import { flush } from "../test/fixtures";
import { emitEvent, invokeCalls, onInvoke } from "../test/tauri";

const runSync = vi.fn();
const restartServerEvents = vi.fn();
const switchCollectionsToCurrentMode = vi.fn(async () => {});
const resetSpotifySession = vi.fn();
const refresh = vi.fn(async () => []);
const finishMove = vi.fn(async () => {});

vi.mock("./sync", () => ({ runSync: () => runSync() }));
vi.mock("./server-events", () => ({ restartServerEvents: () => restartServerEvents() }));
vi.mock("../stores/collections-store", () => ({ switchCollectionsToCurrentMode: () => switchCollectionsToCurrentMode() }));
vi.mock("../spotify/spotify-session", () => ({ resetSpotifySession: () => resetSpotifySession() }));
vi.mock("../stores/library-store", () => ({ useLibraryStore: { getState: () => ({ refresh }) } }));
vi.mock("../peer/peer-session", () => ({ finishMove: () => finishMove() }));

type Session = typeof import("./server-session");
type Ui = typeof import("../stores/ui-store");
type Settings = typeof import("../settings");

const connection = { host: "box", port: 22, user: "me", hostKey: "key", serverId: "srv", serverName: "Home", deviceId: "dev" };
const connectResult = { url: "http://127.0.0.1:5000", hostKey: "key", installed: true, updated: null, newerServer: null, pairingCode: null };

let session: Session;
let ui: Ui;
let settings: Settings;
let server: ReturnType<typeof fakeServerFetch>;
let token: string | null;

/** A fresh session module, with `saved` as the stored server. */
async function load(saved: typeof connection | null = connection, extra: object = {}) {
    vi.resetModules();
    localStorage.setItem("music-player-settings", JSON.stringify({ server: saved, ...extra }));
    settings = await import("../settings");
    ui = await import("../stores/ui-store");
    session = await import("./server-session");
}

function answerDialog(value: boolean | string | null) {
    const dialog = ui.useDialogStore.getState().dialog;
    if (dialog?.type === "confirm") dialog.resolve(value as boolean);
    else if (dialog?.type === "prompt") dialog.resolve(value as string | null);
    else throw new Error("no dialog open");
}

async function waitForDialog() {
    for (let i = 0; i < 50 && !ui.useDialogStore.getState().dialog; i++) await flush();
}

/** Window listeners each fresh module copy adds, removed after each test. */
const windowListeners: [string, EventListenerOrEventListenerObject][] = [];
const addWindowListener = window.addEventListener.bind(window);

beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
        windowListeners.push([type, listener]);
        addWindowListener(type, listener, options as AddEventListenerOptions);
    });
    token = "tok";
    server = fakeServerFetch({
        "GET /api/info": serverInfo,
        "GET /api/devices": [{ id: "dev", name: "PC", createdAt: 1, lastSeenAt: 2, current: true }],
        "GET /api/library/status": libraryStatus,
        "POST /api/pair": { deviceId: "dev", token: "new-tok", serverId: "srv", serverName: "Home" },
    });
    onInvoke("server_token_get", () => token);
    onInvoke("server_token_set", (args: { token: string }) => void (token = args.token));
    onInvoke("server_token_delete", () => void (token = null));
    onInvoke("default_device_name", "My PC");
    onInvoke("ssh_connect", connectResult);
    onInvoke("server_set_active", null);
    onInvoke("ssh_disconnect", null);
    onInvoke("ssh_forget", null);
    [runSync, restartServerEvents, switchCollectionsToCurrentMode, resetSpotifySession, refresh, finishMove].forEach(m => m.mockClear());
    await load();
});

afterEach(() => {
    for (const [type, listener] of windowListeners.splice(0)) window.removeEventListener(type, listener);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("basics", () => {
    it("labels steps and describes errors", () => {
        expect(session.stepLabel("installing")).toBe("Installing the server…");
        expect(session.stepLabel("???")).toBe("Working…");
        expect(session.describeServerError(new ApiError("network", "down"))).toBe("down");
        expect(session.describeServerError({ kind: "authFailed", message: "denied" })).toBe("denied");
        expect(session.describeServerError(new Error("boom"))).toBe("boom");
        expect(session.describeServerError("text")).toBe("text");
    });

    it("checks server folder paths", () => {
        expect(session.isServerFolderPath("/mnt/music")).toBe(true);
        expect(session.isServerFolderPath("~")).toBe(true);
        expect(session.isServerFolderPath("~/Music")).toBe(true);
        expect(session.isServerFolderPath("Music")).toBe(false);
    });

    it("starts connecting with a saved server, and idle without", async () => {
        expect(session.useServerSession.getState().status).toEqual({ kind: "connecting", step: "connecting" });
        await load(null);
        expect(session.useServerSession.getState().status).toEqual({ kind: "none" });
        await expect(session.serverClient()).rejects.toMatchObject({ kind: "unauthorized" });
        expect(await session.connectServer()).toBe(false);
    });

    it("needs a connection for a client", async () => {
        await expect(session.serverClient()).rejects.toMatchObject({ kind: "network" });
        expect(session.isConnected()).toBe(false);
        expect(await session.defaultDeviceName()).toBe("My PC");
    });
});

describe("connectServer", () => {
    it("stays offline, keeping its login, when the server answers with an error", async () => {
        server.route("GET /api/info", () => {
            throw httpError(500, "internal", "database locked");
        });
        expect(await session.connectServer()).toBe(false);
        expect(session.useServerSession.getState()).toMatchObject({ url: null, status: { kind: "offline", message: "database locked" } });
        expect(token).toBe("tok");
        expect(session.isConnected()).toBe(false);
    });

    it("connects over SSH, reports steps and gets everything going", async () => {
        const steps: string[] = [];
        onInvoke("ssh_connect", async () => {
            emitEvent("ssh:progress", "starting");
            steps.push(JSON.stringify(session.useServerSession.getState().status));
            return connectResult;
        });
        expect(await session.connectServer()).toBe(true);
        expect(steps).toEqual([JSON.stringify({ kind: "connecting", step: "starting" })]);
        expect(session.useServerSession.getState()).toMatchObject({ url: connectResult.url, status: { kind: "online" } });
        expect(session.isConnected()).toBe(true);
        expect(invokeCalls("ssh_connect")[0]).toMatchObject({
            request: { host: "box", port: 22, user: "me", hostKey: "key", wantPairingCode: false, deviceName: "My PC" },
        });
        expect(invokeCalls("server_set_active").at(-1)).toEqual({ url: connectResult.url, serverId: "srv" });
        await flush(20);
        expect(restartServerEvents).toHaveBeenCalled();
        expect(refresh).toHaveBeenCalled();
        expect(runSync).toHaveBeenCalled();
        const client = await session.serverClient();
        expect(client.deviceToken).toBe("tok");
    });

    it("shares one attempt between callers", async () => {
        const [a, b] = [session.connectServer(), session.connectServer()];
        expect(a).toBe(b);
        await a;
        expect(invokeCalls("ssh_connect")).toHaveLength(1);
    });

    it("pairs when it has no token", async () => {
        token = null;
        onInvoke("ssh_connect", { ...connectResult, pairingCode: "123456" });
        server.route("POST /api/pair", { deviceId: "dev2", token: "fresh", serverId: "srv", serverName: "Renamed" });
        expect(await session.connectServer()).toBe(true);
        expect(invokeCalls("ssh_connect")[0]).toMatchObject({ request: { wantPairingCode: true } });
        expect(server.calls.find(c => c.path === "/api/pair")?.body).toEqual({ code: "123456", deviceName: "My PC" });
        expect(token).toBe("fresh");
        expect(settings.loadSettings().server).toMatchObject({ deviceId: "dev2", serverName: "Renamed" });
        expect(session.useServerSession.getState().connection?.deviceId).toBe("dev2");
    });

    it("keeps the connection when pairing returns the same device", async () => {
        token = null;
        onInvoke("ssh_connect", { ...connectResult, pairingCode: "1" });
        await session.connectServer();
        expect(session.useServerSession.getState().connection).toEqual(connection);
    });

    it("pairs again once when the server forgot this device", async () => {
        let infoCalls = 0;
        server.route("GET /api/info", () => {
            if (++infoCalls === 1) throw httpError(401, "unauthorized");
            return serverInfo;
        });
        onInvoke("ssh_connect", (args: { request: { wantPairingCode: boolean } }) => ({
            ...connectResult,
            pairingCode: args.request.wantPairingCode ? "code" : null,
        }));
        expect(await session.connectServer()).toBe(true);
        expect(invokeCalls("server_token_delete")).toHaveLength(1);
        expect(token).toBe("new-tok");
    });

    it("gives up when the server refuses the device twice", async () => {
        server.route("GET /api/info", () => {
            throw httpError(401, "unauthorized");
        });
        onInvoke("ssh_connect", { ...connectResult, pairingCode: "code" });
        expect(await session.connectServer()).toBe(false);
        expect(session.useServerSession.getState().status).toEqual({ kind: "offline", message: "The server refused this device." });
    });

    it("goes offline and retries with backoff", async () => {
        vi.useFakeTimers();
        onInvoke("ssh_connect", () => Promise.reject({ kind: "unreachable", message: "No route" }));
        expect(await session.connectServer()).toBe(false);
        expect(session.useServerSession.getState()).toMatchObject({ url: null, status: { kind: "offline", message: "No route" } });
        await vi.advanceTimersByTimeAsync(5000);
        expect(invokeCalls("ssh_connect")).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(9999);
        expect(invokeCalls("ssh_connect")).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(invokeCalls("ssh_connect")).toHaveLength(3);
        // Coming back online resets the backoff and tries right away.
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(0);
        expect(invokeCalls("ssh_connect")).toHaveLength(4);
    });

    it("caps the backoff at a minute", async () => {
        vi.useFakeTimers();
        onInvoke("ssh_connect", () => Promise.reject({ kind: "unreachable", message: "x" }));
        await session.connectServer();
        for (const delay of [5000, 10000, 20000, 40000, 60000, 60000]) {
            const before = invokeCalls("ssh_connect").length;
            await vi.advanceTimersByTimeAsync(delay);
            expect(invokeCalls("ssh_connect").length).toBe(before + 1);
        }
    });

    it.each(["hostKeyChanged", "authFailed"])("doesn't retry a %s error", async kind => {
        vi.useFakeTimers();
        onInvoke("ssh_connect", () => Promise.reject({ kind, message: "nope" }));
        await session.connectServer();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(invokeCalls("ssh_connect")).toHaveLength(1);
    });

    it("ignores the online event while connected or without a server", async () => {
        await session.connectServer();
        window.dispatchEvent(new Event("online"));
        await flush();
        expect(invokeCalls("ssh_connect")).toHaveLength(1);
    });

    it("announces a server update", async () => {
        const cases: [object, string][] = [
            [{ from: "0.1", to: "0.2" }, "Server was updated from v0.1 → v0.2"],
            [{ from: "0.2", to: "0.2" }, "Server was updated (v0.2)"],
            [{ from: null, to: "0.2" }, "Server was updated to v0.2"],
            [{ from: null, to: null }, "Server was updated"],
        ];
        for (const [updated, message] of cases) {
            await load();
            onInvoke("ssh_connect", { ...connectResult, updated });
            await session.connectServer();
            expect(ui.useToastStore.getState().toasts[0]?.message).toBe(message);
        }
    });

    it("mentions a newer server once per run", async () => {
        onInvoke("ssh_connect", { ...connectResult, newerServer: "9.0" });
        await session.connectServer();
        expect(ui.useToastStore.getState().toasts[0]?.message).toContain("newer version (v9.0)");
        ui.useToastStore.setState({ toasts: [] });
        session.connectionLost();
        await flush(30);
        expect(ui.useToastStore.getState().toasts).toEqual([]);
    });
});

describe("connectionLost", () => {
    it("marks offline and reconnects", async () => {
        await session.connectServer();
        const statuses: string[] = [];
        session.useServerSession.subscribe(state => statuses.push(JSON.stringify(state.status)));
        session.connectionLost("gone");
        await flush(20);
        // Offline for a moment, then straight into reconnecting.
        expect(statuses.slice(0, 2)).toEqual([JSON.stringify({ kind: "offline", message: "gone" }), JSON.stringify({ kind: "connecting", step: "connecting" })]);
        expect(invokeCalls("ssh_connect")).toHaveLength(2);
    });

    it("does nothing unless online", () => {
        session.connectionLost();
        expect(session.useServerSession.getState().status.kind).toBe("connecting");
    });
});

describe("setUpServer", () => {
    beforeEach(async () => {
        await load(null);
        token = null;
        onInvoke("ssh_connect", { ...connectResult, pairingCode: "999" });
    });

    it("refuses while peer sync is on", async () => {
        await load(null, { peer: true });
        expect(await session.setUpServer("box", "me", "pw")).toBe(false);
        expect(session.useServerSession.getState().setup).toMatchObject({ phase: "error", message: expect.stringContaining("Move to a server") });
    });

    it("sets up, pairs, saves the connection and switches the library", async () => {
        expect(await session.setUpServer(" box ", " me ", "pw", 2222)).toBe(true);
        expect(invokeCalls("ssh_connect")[0]).toMatchObject({
            request: { host: "box", user: "me", password: "pw", port: 2222, hostKey: null, wantPairingCode: true },
        });
        expect(settings.loadSettings().server).toEqual({ ...connection, port: 2222, serverName: "Home" });
        expect(session.useServerSession.getState()).toMatchObject({ status: { kind: "online" }, setup: { phase: "idle" } });
        expect(ui.useToastStore.getState().toasts[0].message).toBe("Server set up");
        expect(resetSpotifySession).toHaveBeenCalled();
        expect(switchCollectionsToCurrentMode).toHaveBeenCalled();
        expect(token).toBe("new-tok");
    });

    it("moves a peer-synced library to the server", async () => {
        await load(null, { peer: true });
        onInvoke("ssh_connect", { ...connectResult, pairingCode: "1", updated: { from: "1", to: "2" } });
        expect(await session.setUpServer("box", "me", "", 22, { fromPeerSync: true })).toBe(true);
        expect(settings.loadSettings()).toMatchObject({ peer: false, peerMoved: true });
        expect(ui.useToastStore.getState().toasts[0].message).toContain("updated");
    });

    it("asks to confirm an unknown server's identity", async () => {
        let attempt = 0;
        onInvoke("ssh_connect", (args: { request: { hostKey: string | null } }) => {
            if (++attempt === 1) return Promise.reject({ kind: "confirmHostKey", message: "SHA256:abc", fingerprint: "fp" });
            expect(args.request.hostKey).toBe("fp");
            return { ...connectResult, pairingCode: "1" };
        });
        const setup = session.setUpServer("box", "me", "pw");
        await waitForDialog();
        expect(session.useServerSession.getState().setup).toEqual({ phase: "working", step: "checkingIdentity" });
        expect((ui.useDialogStore.getState().dialog as { message: string }).message).toContain("SHA256:abc");
        answerDialog(true);
        expect(await setup).toBe(true);
    });

    it("stops when the identity isn't confirmed", async () => {
        onInvoke("ssh_connect", () => Promise.reject({ kind: "confirmHostKey", message: "m", fingerprint: "fp" }));
        const setup = session.setUpServer("box", "me", "pw");
        await waitForDialog();
        answerDialog(false);
        expect(await setup).toBe(false);
        expect(session.useServerSession.getState().setup).toEqual({ phase: "idle" });
    });

    it("asks where a new server keeps the music, offering the last answer again", async () => {
        onInvoke("ssh_connect", (args: { request: { libraryDir?: string } }) =>
            args.request.libraryDir ? Promise.reject({ kind: "unreachable", message: "lost" }) : Promise.reject({ kind: "needsLibraryDir", message: "m", suggested: "~/Music" })
        );
        const first = session.setUpServer("box", "me", "pw");
        await waitForDialog();
        const prompt = ui.useDialogStore.getState().dialog as { initialValue: string; isValid: (v: string) => boolean };
        expect(prompt.initialValue).toBe("~/Music");
        expect(prompt.isValid("/mnt/music")).toBe(true);
        expect(prompt.isValid("music")).toBe(false);
        answerDialog("/mnt/music");
        expect(await first).toBe(false);
        expect(session.useServerSession.getState().setup).toMatchObject({ phase: "error", message: "lost" });

        ui.useDialogStore.setState({ dialog: null });
        const second = session.setUpServer("box", "me", "pw");
        await waitForDialog();
        expect((ui.useDialogStore.getState().dialog as { initialValue: string }).initialValue).toBe("/mnt/music");
        answerDialog(null);
        expect(await second).toBe(false);
        expect(session.useServerSession.getState().setup).toEqual({ phase: "idle" });
    });

    it("uses ~/Music when the server suggests nothing", async () => {
        onInvoke("ssh_connect", () => Promise.reject({ kind: "needsLibraryDir", message: "m" }));
        const setup = session.setUpServer("box", "me", "pw");
        await waitForDialog();
        expect((ui.useDialogStore.getState().dialog as { initialValue: string }).initialValue).toBe("~/Music");
        answerDialog(null);
        await setup;
    });

    it("shows the device key after a refused login", async () => {
        onInvoke("ssh_connect", () => Promise.reject({ kind: "authFailed", message: "Denied", publicKey: "ssh-ed25519 AAA" }));
        expect(await session.setUpServer("box", "me", "")).toBe(false);
        expect(session.useServerSession.getState().setup).toEqual({ phase: "error", message: "Denied", publicKey: "ssh-ed25519 AAA" });

        onInvoke("ssh_connect", () => Promise.reject({ kind: "authFailed", message: "Denied", publicKey: null }));
        await session.setUpServer("box", "me", "");
        expect(session.useServerSession.getState().setup).toEqual({ phase: "error", message: "Denied", publicKey: undefined });
    });

    it("fails without a pairing code, or on a non-SSH error", async () => {
        onInvoke("ssh_connect", connectResult);
        expect(await session.setUpServer("box", "me", "")).toBe(false);
        expect(session.useServerSession.getState().setup).toMatchObject({ message: "The server didn't give a pairing code." });

        onInvoke("ssh_connect", () => Promise.reject(new Error("crash")));
        await session.setUpServer("box", "me", "");
        expect(session.useServerSession.getState().setup).toMatchObject({ message: "crash" });
    });

    it("doesn't ask twice for the same thing", async () => {
        onInvoke("ssh_connect", (args: { request: { hostKey: string | null } }) =>
            Promise.reject({ kind: "confirmHostKey", message: "again", fingerprint: args.request.hostKey ? "other" : "fp" })
        );
        const setup = session.setUpServer("box", "me", "pw");
        await waitForDialog();
        answerDialog(true);
        expect(await setup).toBe(false);
        expect(session.useServerSession.getState().setup).toMatchObject({ phase: "error", message: "again" });
    });
});

describe("forgetServer", () => {
    it("disconnects, forgets the login and switches the library back", async () => {
        await session.connectServer();
        await session.forgetServer();
        expect(settings.loadSettings().server).toBeNull();
        expect(session.useServerSession.getState()).toMatchObject({ connection: null, status: { kind: "none" } });
        expect(invokeCalls("server_token_delete")).toHaveLength(1);
        expect(invokeCalls("ssh_forget")).toEqual([{ host: "box", port: 22, user: "me" }]);
        expect(invokeCalls("server_set_active").at(-1)).toEqual({ url: null, serverId: null });
        expect(switchCollectionsToCurrentMode).toHaveBeenCalled();
        expect(finishMove).not.toHaveBeenCalled();
    });

    it("cancels a pending reconnect, survives failures, and finishes a peer move", async () => {
        vi.useFakeTimers();
        onInvoke("ssh_connect", () => Promise.reject({ kind: "unreachable", message: "x" }));
        await session.connectServer();
        onInvoke("ssh_disconnect", () => Promise.reject("x"));
        onInvoke("server_token_delete", () => Promise.reject("x"));
        onInvoke("ssh_forget", () => Promise.reject("x"));
        onInvoke("server_set_active", () => Promise.reject("x"));
        refresh.mockRejectedValueOnce(new Error("no library"));
        settings.mergeSettings({ peerMoved: true });
        await session.forgetServer();
        expect(finishMove).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(invokeCalls("ssh_connect")).toHaveLength(1);
    });

    it("works without a connection", async () => {
        await load(null);
        await session.forgetServer();
        expect(invokeCalls("ssh_forget")).toEqual([]);
    });
});

describe("server info and devices", () => {
    beforeEach(async () => {
        await session.connectServer();
        await flush(20);
    });

    it("loads info, devices and library status", async () => {
        await session.refreshServer();
        expect(session.useServerSession.getState()).toMatchObject({ info: serverInfo, library: libraryStatus, error: null });
        expect(session.useServerSession.getState().devices).toHaveLength(1);
    });

    it("does nothing while not connected", async () => {
        await load();
        await session.refreshServer();
        expect(session.useServerSession.getState().info).toBeNull();
    });

    it("follows a running scan and reloads the songs at its end", async () => {
        vi.useFakeTimers();
        let polls = 0;
        server.route("GET /api/library/status", () => ({ ...libraryStatus, scanning: ++polls < 3 }));
        refresh.mockClear();
        await session.refreshServer();
        await vi.advanceTimersByTimeAsync(3000);
        // One from refreshServer, then two more until it's done.
        expect(polls).toBe(3);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(session.useServerSession.getState().library?.scanning).toBe(false);
    });

    it("rescans the library", async () => {
        server.route("POST /api/library/scan", { ...libraryStatus, scanning: true });
        await session.rescanServerLibrary();
        await flush(20);
        expect(server.calls.some(c => c.method === "POST" && c.path === "/api/library/scan")).toBe(true);
    });

    it("reports a failed rescan or scan follow-up", async () => {
        server.route("POST /api/library/scan", () => {
            throw httpError(500, "internal", "disk");
        });
        await session.rescanServerLibrary();
        expect(session.useServerSession.getState().error).toBe("Couldn't rescan the server's library: disk");

        server.route("POST /api/library/scan", { ...libraryStatus, scanning: true });
        server.route("GET /api/library/status", () => {
            throw httpError(500, "internal", "gone");
        });
        await session.rescanServerLibrary();
        await flush(20);
        expect(session.useServerSession.getState().error).toBe("Couldn't follow the library scan: gone");
    });

    it("renames this device", async () => {
        await session.refreshServer();
        server.route("PATCH /api/devices/current", { id: "dev", name: "Laptop", createdAt: 1, lastSeenAt: 3, current: true });
        expect(await session.renameThisDevice("Laptop")).toBe(true);
        expect(session.useServerSession.getState().devices?.[0].name).toBe("Laptop");
    });

    it("removes another device", async () => {
        server.route("GET /api/devices", [
            { id: "dev", name: "PC", createdAt: 1, lastSeenAt: 2, current: true },
            { id: "phone", name: "Phone", createdAt: 1, lastSeenAt: 2, current: false },
        ]);
        await session.refreshServer();
        server.route("DELETE /api/devices/phone", undefined);
        expect(await session.removeOtherDevice("phone")).toBe(true);
        expect(session.useServerSession.getState().devices?.map(d => d.id)).toEqual(["dev"]);
    });

    it("leaves the device list empty when it wasn't loaded", async () => {
        session.useServerSession.setState({ devices: null });
        server.route("PATCH /api/devices/current", { id: "dev", name: "x", createdAt: 1, lastSeenAt: 3, current: true });
        server.route("DELETE /api/devices/phone", undefined);
        await session.renameThisDevice("x");
        await session.removeOtherDevice("phone");
        expect(session.useServerSession.getState().devices).toBeNull();
    });

    it("reports failed device changes", async () => {
        server.route("PATCH /api/devices/current", () => {
            throw httpError(400, "invalid", "Too long");
        });
        expect(await session.renameThisDevice("x".repeat(500))).toBe(false);
        expect(session.useServerSession.getState().error).toBe("Couldn't rename this device: Too long");
        expect(await session.removeOtherDevice("nope")).toBe(false);
    });

    it("treats a network failure as a lost connection", async () => {
        server.fetch.mockImplementationOnce(async () => networkError());
        const statuses: string[] = [];
        session.useServerSession.subscribe(state => statuses.push(state.status.kind));
        await session.refreshServer();
        await flush(20);
        expect(statuses[0]).toBe("offline");
        expect(invokeCalls("ssh_connect")).toHaveLength(2);
    });
});

describe("changeServerLibraryDir", () => {
    beforeEach(async () => {
        await session.connectServer();
        session.useServerSession.setState({ library: libraryStatus });
    });

    it("asks for a new folder and moves the library", async () => {
        onInvoke("ssh_set_library_dir", "/mnt/music");
        const change = session.changeServerLibraryDir();
        await waitForDialog();
        const prompt = ui.useDialogStore.getState().dialog as { initialValue: string; isValid: (v: string) => boolean; message: string };
        expect(prompt.initialValue).toBe("/music");
        expect(prompt.isValid("/music")).toBe(false);
        expect(prompt.isValid("/mnt/music")).toBe(true);
        answerDialog("/mnt/music");
        expect(await change).toBe(true);
        expect(invokeCalls("ssh_set_library_dir")).toEqual([{ path: "/mnt/music" }]);
        expect(session.useServerSession.getState().status).toEqual({ kind: "online" });
    });

    it("does nothing when cancelled", async () => {
        session.useServerSession.setState({ library: null, info: null });
        const change = session.changeServerLibraryDir();
        await waitForDialog();
        expect((ui.useDialogStore.getState().dialog as { message: string }).message).toContain("the current folder");
        answerDialog(null);
        expect(await change).toBe(false);
    });

    it("stays connected after a failure when SSH is still up", async () => {
        onInvoke("ssh_set_library_dir", () => Promise.reject({ kind: "other", message: "Permission denied" }));
        onInvoke("ssh_connected", true);
        const change = session.changeServerLibraryDir();
        await waitForDialog();
        answerDialog("/root/x");
        expect(await change).toBe(false);
        expect(session.useServerSession.getState()).toMatchObject({
            status: { kind: "online" },
            error: "Couldn't change the music folder: Permission denied",
        });
    });

    it("reconnects when SSH went away", async () => {
        onInvoke("ssh_set_library_dir", () => Promise.reject({ kind: "unreachable", message: "lost" }));
        onInvoke("ssh_connected", () => Promise.reject("x"));
        const change = session.changeServerLibraryDir();
        await waitForDialog();
        const statuses: string[] = [];
        session.useServerSession.subscribe(state => statuses.push(JSON.stringify(state.status)));
        answerDialog("/x");
        expect(await change).toBe(false);
        expect(statuses).toContain(JSON.stringify({ kind: "offline", message: "lost" }));
        await flush(20);
        expect(invokeCalls("ssh_connect")).toHaveLength(2);
    });
});

describe("restartServer", () => {
    beforeEach(async () => {
        await session.connectServer();
        restartServerEvents.mockClear();
        refresh.mockClear();
    });

    it("restarts the server, then reloads it and its songs", async () => {
        onInvoke("ssh_restart_server", null);
        const statuses: string[] = [];
        session.useServerSession.subscribe(state => statuses.push(JSON.stringify(state.status)));
        expect(await session.restartServer()).toBe(true);
        expect(statuses[0]).toBe(JSON.stringify({ kind: "connecting", step: "restarting" }));
        expect(session.useServerSession.getState()).toMatchObject({ status: { kind: "online" }, error: null, library: libraryStatus });
        expect(restartServerEvents).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalled();
    });

    it("stays connected after a failure when SSH is still up", async () => {
        onInvoke("ssh_restart_server", () => Promise.reject({ kind: "other", message: "systemd said no" }));
        onInvoke("ssh_connected", true);
        expect(await session.restartServer()).toBe(false);
        expect(session.useServerSession.getState()).toMatchObject({
            status: { kind: "online" },
            error: "Couldn't restart the server: systemd said no",
        });
        await vi.waitFor(() => expect(restartServerEvents).toHaveBeenCalledTimes(1));
    });

    it("reconnects when SSH went away", async () => {
        onInvoke("ssh_restart_server", () => Promise.reject({ kind: "unreachable", message: "lost" }));
        onInvoke("ssh_connected", false);
        const statuses: string[] = [];
        session.useServerSession.subscribe(state => statuses.push(JSON.stringify(state.status)));
        expect(await session.restartServer()).toBe(false);
        expect(statuses).toContain(JSON.stringify({ kind: "offline", message: "lost" }));
        await flush(20);
        expect(invokeCalls("ssh_connect")).toHaveLength(2);
    });
});

describe("applyLibraryStatus", () => {
    const toasts = () => ui.useToastStore.getState().toasts.map(toast => toast.message);

    it("shows the server's library status", () => {
        session.applyLibraryStatus({ ...libraryStatus, scanning: true });
        expect(session.useServerSession.getState().library).toMatchObject({ scanning: true });
        expect(toasts()).toEqual([]);
    });

    it("ignores a payload it can't read", () => {
        session.useServerSession.setState({ library: libraryStatus });
        session.applyLibraryStatus({ scanning: "maybe" });
        expect(session.useServerSession.getState().library).toBe(libraryStatus);
    });

    it("warns once when the music folder drops out, for 12 seconds, and again after it's back", () => {
        vi.useFakeTimers();
        const problem = "The music folder /mnt/music can't be read.";
        session.applyLibraryStatus({ ...libraryStatus, folderProblem: problem });
        expect(toasts()).toEqual([problem]);
        vi.advanceTimersByTime(11_999);
        expect(toasts()).toEqual([problem]);
        vi.advanceTimersByTime(1);
        expect(toasts()).toEqual([]);
        // Still a problem: no second warning.
        session.applyLibraryStatus({ ...libraryStatus, folderProblem: problem });
        expect(toasts()).toEqual([]);
        // Back, then gone again.
        session.applyLibraryStatus({ ...libraryStatus, folderProblem: null });
        expect(session.useServerSession.getState().library?.folderProblem).toBeNull();
        session.applyLibraryStatus({ ...libraryStatus, folderProblem: problem });
        expect(toasts()).toEqual([problem]);
    });
});

describe("song cache", () => {
    it("applies the cache limit and song quality", async () => {
        onInvoke("server_cache_configure", null);
        onInvoke("server_song_quality", null);
        onInvoke("server_cache_usage", { bytes: 1, files: 1, pinnedBytes: 0, pinnedFiles: 0 });
        vi.useFakeTimers();
        await session.setCacheLimit(512);
        expect(invokeCalls("server_cache_configure")).toEqual([{ maxBytes: 512 * 1024 * 1024 }]);
        await vi.advanceTimersByTimeAsync(500);
        expect(session.useServerSession.getState().cacheUsage).toMatchObject({ bytes: 1 });
        await session.setCacheLimit(null);
        expect(invokeCalls("server_cache_configure").at(-1)).toEqual({ maxBytes: null });
        await session.setSongQuality("small");
        expect(invokeCalls("server_song_quality")).toEqual([{ small: true }]);
        expect(settings.loadSettings().songQuality).toBe("small");
    });

    it("logs failures", async () => {
        onInvoke("server_cache_configure", () => Promise.reject("x"));
        onInvoke("server_song_quality", () => Promise.reject("x"));
        onInvoke("server_cache_usage", () => Promise.reject("x"));
        await session.applyCacheLimit();
        await session.applySongQuality();
        await session.loadCacheUsage();
        expect(console.error).toHaveBeenCalledTimes(3);
    });

    it("clears the cache and re-measures, even after a failure", async () => {
        onInvoke("server_cache_usage", { bytes: 0, files: 0, pinnedBytes: 0, pinnedFiles: 0 });
        onInvoke("server_cache_clear", () => Promise.reject("busy"));
        await expect(session.clearSongCache()).rejects.toBe("busy");
        expect(session.useServerSession.getState().cacheUsage).toMatchObject({ files: 0 });
    });
});
