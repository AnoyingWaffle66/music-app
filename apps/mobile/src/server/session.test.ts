import type { ServerConnection } from "../settings";

// In-memory secure store and device name.
const mockSecrets = new Map<string, string>();
jest.mock("expo-secure-store", () => ({
    getItemAsync: async (key: string) => mockSecrets.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void mockSecrets.set(key, value),
    deleteItemAsync: async (key: string) => void mockSecrets.delete(key),
}));
const mockDevice: { deviceName: string | null; modelName: string | null } = { deviceName: "Pixel", modelName: "Pixel 9" };
jest.mock("expo-device", () => ({
    get deviceName() {
        return mockDevice.deviceName;
    },
    get modelName() {
        return mockDevice.modelName;
    },
}));

/** The server program behind the tunnel: answers fetch by method and path. */
type Reply = { status?: number; body?: unknown } | "down";
let routes: Record<string, (init: RequestInit) => Reply>;
const fetched: { method: string; url: string; auth?: string; body?: unknown }[] = [];

const HEALTH = { service: "music-server", version: "1", serverId: "srv/1", name: "Home" };
const PAIRED = { deviceId: "dev-1", token: "tok-1", serverId: "srv/1", serverName: "Home" };

function defaultRoutes(): typeof routes {
    return {
        "GET /api/health": () => ({ body: HEALTH }),
        "POST /api/pair": () => ({ body: PAIRED }),
        "GET /api/devices": () => ({ body: [] }),
        "DELETE /api/devices/dev-1": () => ({ status: 204 }),
    };
}

let session: typeof import("./session");
let ssh: typeof import("../../test/fake-native").ssh;
let settings: typeof import("../settings").settings;
let updateSettings: typeof import("../settings").updateSettings;
let ApiError: typeof import("@music/api-client").ApiError;

const CONNECTION: ServerConnection = {
    host: "box",
    port: 22,
    user: "me",
    hostKey: "HOSTKEY",
    serverId: "srv/1",
    serverName: "Home",
    deviceId: "dev-1",
};

function load(saved: Partial<import("../settings").Settings> = {}) {
    jest.resetModules();
    ssh = require("../../test/fake-native").ssh;
    ssh.reset();
    ({ settings, updateSettings } = require("../settings"));
    updateSettings({ server: null, peer: false, ...saved });
    ApiError = require("@music/api-client").ApiError;
    session = require("./session");
}

/** Answers `exec` by matching the command. */
function execAnswers(answer: (command: string, stdin: string | null) => { status: number | null; stdout?: string; stderr?: string }) {
    ssh.native.exec.mockImplementation(
        async (command: string, stdin: string | null) =>
            ({ stdout: "", stderr: "", ...answer(command, stdin) }) as { status: number; stdout: string; stderr: string },
    );
}

/** A server installed on port 4000 that hands out pairing code "ABC". */
function serverInstalled() {
    execAnswers(command => {
        if (command.includes("cat")) return { status: 0, stdout: 'name = "x"\nlisten = "127.0.0.1:4000"\n' };
        if (command.includes("pairing-code")) return { status: 0, stdout: JSON.stringify({ code: "ABC", expiresAt: 1 }) };
        return { status: 0 };
    });
}

const commands = () => ssh.native.exec.mock.calls.map(c => c[0]);
const state = () => session.useSession.getState();
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const form = { host: " box ", port: 22, user: " me ", password: "pw" };

beforeEach(() => {
    mockSecrets.clear();
    mockDevice.deviceName = "Pixel";
    mockDevice.modelName = "Pixel 9";
    fetched.length = 0;
    routes = defaultRoutes();
    globalThis.fetch = jest.fn(async (url: string, init: RequestInit = {}) => {
        const path = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "");
        const method = init.method ?? "GET";
        fetched.push({
            method,
            url,
            auth: (init.headers as Record<string, string> | undefined)?.Authorization,
            body: init.body ? JSON.parse(init.body as string) : undefined,
        });
        const route = routes[`${method} ${path}`];
        const reply = route ? route(init) : { status: 404 };
        if (reply === "down") throw new TypeError("Network request failed");
        const status = reply.status ?? 200;
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => (reply.body === undefined ? "" : JSON.stringify(reply.body)),
        } as Response;
    }) as never;
});
afterEach(() => {
    jest.useRealTimers();
});

describe("small helpers", () => {
    it("names the phone after the device, its model, or just 'Phone'", () => {
        load();
        expect(session.deviceName()).toBe("Pixel");
        mockDevice.deviceName = null;
        expect(session.deviceName()).toBe("Pixel 9");
        mockDevice.modelName = null;
        expect(session.deviceName()).toBe("Phone");
    });

    it("describes errors of any kind", () => {
        load();
        expect(session.describeServerError(new ApiError("network", "offline"))).toBe("offline");
        expect(session.describeServerError(new Error("boom"))).toBe("boom");
        expect(session.describeServerError("plain")).toBe("plain");
    });

    it("has no client until connected", async () => {
        load();
        await expect(session.serverClient()).rejects.toMatchObject({ kind: "network" });
        session.useSession.setState({ url: "http://127.0.0.1:1", token: "t" });
        await expect(session.serverClient()).resolves.toBeDefined();
    });

    it("starts out connecting only when a server was joined", () => {
        load();
        expect(state().status).toEqual({ kind: "none" });
        expect(session.hasServer()).toBe(false);
        load({ server: CONNECTION });
        expect(state().status).toEqual({ kind: "connecting", step: "Connecting…" });
        expect(session.hasServer()).toBe(true);
    });
});

describe("joining", () => {
    it("signs in, saves the phone's key, finds the server and pairs", async () => {
        load();
        ssh.native.connect.mockResolvedValueOnce({ ok: true, hostKey: "HK", signIn: "password" });
        serverInstalled();
        const onUp = jest.fn();
        session.onConnected(onUp);

        const steps: string[] = [];
        session.useSession.subscribe(s => s.setup.phase === "working" && steps.push(s.setup.step));
        await session.joinServer(form);

        expect(steps).toEqual(["Connecting…", "Saving this phone's key…", "Finding the server…", "Pairing this phone…"]);
        // The key is made once and kept, under a name the secure store accepts.
        expect(ssh.native.generateDeviceKey).toHaveBeenCalledWith("music-app Pixel");
        expect(mockSecrets.get("ssh-key.me_box_22")).toBe("PRIVATE");
        expect(ssh.native.connect).toHaveBeenCalledWith({
            host: "box",
            port: 22,
            user: "me",
            password: "pw",
            deviceKey: "PRIVATE",
            expectedHostKey: null,
        });
        // The key goes in on stdin, through the desktop's snippet.
        const add = ssh.native.exec.mock.calls.find(c => c[0].includes("authorized_keys"))!;
        expect(add[1]).toBe("ssh-ed25519 AAA music-app Pixel\n");
        expect(ssh.native.openTunnel).toHaveBeenCalledWith(4000);
        expect(fetched.find(f => f.method === "POST")!.body).toEqual({ code: "ABC", deviceName: "Pixel" });
        expect(mockSecrets.get("server-token.srv_1")).toBe("tok-1");

        expect(settings().server).toEqual({ ...CONNECTION, hostKey: "HK" });
        expect(state()).toMatchObject({
            url: "http://127.0.0.1:50000",
            token: "tok-1",
            status: { kind: "online" },
            setup: { phase: "idle" },
        });
        expect(onUp).toHaveBeenCalledTimes(1);
    });

    it("skips saving the key when it already signed in with it, and reuses a saved key", async () => {
        load();
        mockSecrets.set("ssh-key.me_box_22", "SAVED");
        serverInstalled();
        await session.joinServer(form);
        expect(ssh.native.generateDeviceKey).not.toHaveBeenCalled();
        expect(ssh.native.connect.mock.calls[0][0]).toMatchObject({ deviceKey: "SAVED" });
        expect(commands().some(c => c.includes("authorized_keys"))).toBe(false);
        expect(state().status).toEqual({ kind: "online" });
    });

    it("refuses while the phone syncs with devices directly", async () => {
        load({ peer: true });
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ phase: "error", message: expect.stringContaining("syncs with your devices directly") });
        expect(ssh.native.connect).not.toHaveBeenCalled();
    });

    it("asks for the address and username", async () => {
        load();
        await session.joinServer({ ...form, host: "  " });
        expect(state().setup).toEqual({ phase: "error", message: "Enter the server's address and your username on it." });
        await session.joinServer({ ...form, user: "" });
        expect(state().setup.phase).toBe("error");
        expect(ssh.native.connect).not.toHaveBeenCalled();
    });

    it("stops to have a new server's identity checked, then joins with it", async () => {
        load();
        ssh.native.connect.mockResolvedValueOnce({
            ok: false,
            kind: "confirmHostKey",
            message: "New server",
            methods: [],
            fingerprint: "SHA256:abc",
        });
        await session.joinServer(form);
        expect(state().setup).toEqual({ phase: "confirmHostKey", message: "New server", fingerprint: "SHA256:abc" });
        expect(ssh.native.exec).not.toHaveBeenCalled();

        session.cancelSetup();
        expect(state().setup).toEqual({ phase: "idle" });

        serverInstalled();
        await session.joinServer(form, "SHA256:abc");
        expect(ssh.native.connect.mock.calls[1][0]).toMatchObject({ expectedHostKey: "SHA256:abc" });
        expect(state().status).toEqual({ kind: "online" });
    });

    it("treats a confirmation without a fingerprint as a failure", async () => {
        load();
        ssh.native.connect.mockResolvedValueOnce({ ok: false, kind: "confirmHostKey", message: "Odd", methods: [], fingerprint: null });
        await session.joinServer(form);
        expect(state().setup).toEqual({ phase: "error", message: "Odd", publicKey: undefined });
    });

    it("offers the phone's key to add by hand when the server takes keys only", async () => {
        load();
        ssh.native.connect.mockResolvedValueOnce({ ok: false, kind: "authFailed", message: "Refused", methods: ["publickey"] });
        await session.joinServer(form);
        expect(state().setup).toEqual({ phase: "error", message: "Refused", publicKey: "ssh-ed25519 AAA music-app Pixel" });
    });

    it("doesn't offer the key when a password would have done", async () => {
        load();
        ssh.native.connect.mockResolvedValueOnce({
            ok: false,
            kind: "authFailed",
            message: "Wrong password",
            methods: ["publickey", "password"],
        });
        await session.joinServer(form);
        expect(state().setup).toEqual({ phase: "error", message: "Wrong password", publicKey: undefined });

        ssh.native.connect.mockResolvedValueOnce({ ok: false, kind: "authFailed", message: "No methods", methods: [] });
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ publicKey: undefined });
    });

    it("reports a key that couldn't be saved", async () => {
        load();
        ssh.native.connect.mockResolvedValueOnce({ ok: true, hostKey: "HK", signIn: "password" });
        execAnswers(() => ({ status: 1, stderr: " disk full \n" }));
        await session.joinServer(form);
        expect(state().setup).toEqual({
            phase: "error",
            message: "Couldn't save this phone's key on the server: disk full",
            publicKey: undefined,
        });
        expect(ssh.native.disconnect).toHaveBeenCalled();
    });

    it("sends the user to the desktop when there's no server on the account", async () => {
        load();
        execAnswers(() => ({ status: 1 }));
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ phase: "error", message: expect.stringContaining("no music server on this account") });
        expect(ssh.native.disconnect).toHaveBeenCalled();
        expect(settings().server).toBeNull();
    });

    it("treats a config without a usable port as no server", async () => {
        load();
        for (const stdout of ['name = "x"\n', 'listen = "127.0.0.1:abc"\n', 'listen = "127.0.0.1:0"\n']) {
            execAnswers(() => ({ status: 0, stdout }));
            await session.joinServer(form);
            expect(state().setup).toMatchObject({ message: expect.stringContaining("no music server") });
        }
    });

    it("reports a pairing code the server wouldn't give", async () => {
        load();
        execAnswers(command => {
            if (command.includes("cat")) return { status: 0, stdout: "listen = 127.0.0.1:4000" };
            if (command.includes("pairing-code")) return { status: 1, stderr: "", stdout: " not allowed " };
            return { status: 0 };
        });
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ message: "Couldn't pair this phone: not allowed" });

        execAnswers(command => {
            if (command.includes("cat")) return { status: 0, stdout: "listen = 127.0.0.1:4000" };
            if (command.includes("pairing-code")) return { status: 2, stderr: "locked", stdout: "ignored" };
            return { status: 0 };
        });
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ message: "Couldn't pair this phone: locked" });
    });

    it("reports a server that answers with an error, without starting it", async () => {
        load();
        serverInstalled();
        routes["GET /api/health"] = () => ({ status: 500 });
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ phase: "error", message: "The server failed (HTTP 500)." });
        expect(commands().some(c => c.includes("service start"))).toBe(false);
    });

    it("starts the server program when it isn't answering, then joins", async () => {
        jest.useFakeTimers();
        load();
        serverInstalled();
        let tries = 0;
        routes["GET /api/health"] = () => (++tries <= 3 ? "down" : { body: HEALTH });
        const joining = session.joinServer(form);
        await jest.advanceTimersByTimeAsync(500 * 3);
        await joining;
        expect(commands().some(c => c.includes("service start --config"))).toBe(true);
        expect(tries).toBe(4);
        expect(state().status).toEqual({ kind: "online" });
    });

    it("gives up on a server program that never answers", async () => {
        jest.useFakeTimers();
        load();
        serverInstalled();
        routes["GET /api/health"] = () => "down";
        const joining = session.joinServer(form);
        await jest.advanceTimersByTimeAsync(500 * 10);
        await joining;
        expect(state().setup).toMatchObject({ message: expect.stringContaining("isn't answering") });
        expect(fetched.filter(f => f.url.endsWith("/api/health"))).toHaveLength(11);
    });

    it("still reports the error when disconnecting fails too", async () => {
        load();
        ssh.native.connect.mockRejectedValueOnce(new Error("socket closed"));
        ssh.native.disconnect.mockRejectedValueOnce(new Error("not connected"));
        await session.joinServer(form);
        expect(state().setup).toMatchObject({ phase: "error", message: "socket closed" });
    });
});

describe("staying connected", () => {
    /** A joined server with a working token. */
    function joined() {
        load({ server: CONNECTION });
        mockSecrets.set("ssh-key.me_box_22", "KEY");
        mockSecrets.set("server-token.srv_1", "tok-0");
        serverInstalled();
    }

    it("does nothing without a server", async () => {
        load();
        session.useSession.setState({ status: { kind: "online" } });
        await session.connectServer();
        expect(state().status).toEqual({ kind: "none" });
        expect(ssh.native.connect).not.toHaveBeenCalled();
    });

    it("reconnects with the saved key, host key and token", async () => {
        joined();
        const onUp = jest.fn();
        const off = session.onConnected(onUp);
        const first = session.connectServer();
        // A second call while connecting shares the first.
        expect(session.connectServer()).toBe(first);
        expect(state().status).toEqual({ kind: "connecting", step: "Connecting…" });
        await first;

        expect(ssh.native.connect).toHaveBeenCalledTimes(1);
        expect(ssh.native.connect.mock.calls[0][0]).toMatchObject({ deviceKey: "KEY", expectedHostKey: "HOSTKEY" });
        expect(fetched.find(f => f.url.endsWith("/api/devices"))!.auth).toBe("Bearer tok-0");
        expect(fetched.some(f => f.method === "POST")).toBe(false);
        expect(state()).toMatchObject({ url: "http://127.0.0.1:50000", token: "tok-0", status: { kind: "online" } });
        expect(onUp).toHaveBeenCalledTimes(1);

        // Already online: nothing to do.
        await session.connectServer();
        expect(ssh.native.connect).toHaveBeenCalledTimes(1);

        // Unless SSH dropped underneath.
        off();
        ssh.native.isConnected.mockReturnValueOnce(false);
        await session.connectServer();
        expect(ssh.native.connect).toHaveBeenCalledTimes(2);
        expect(onUp).toHaveBeenCalledTimes(1);
    });

    it("keeps the server's new name", async () => {
        joined();
        routes["GET /api/health"] = () => ({ body: { ...HEALTH, name: "Attic" } });
        await session.connectServer();
        expect(settings().server!.serverName).toBe("Attic");
    });

    it("pairs again when the token is refused or missing", async () => {
        joined();
        routes["GET /api/devices"] = () => ({ status: 401, body: { error: { kind: "unauthorized", message: "no" } } });
        routes["POST /api/pair"] = () => ({ body: { ...PAIRED, deviceId: "dev-2", token: "tok-2" } });
        const steps: string[] = [];
        session.useSession.subscribe(s => s.status.kind === "connecting" && steps.push(s.status.step));
        await session.connectServer();
        expect(steps).toContain("Pairing this phone…");
        expect(state()).toMatchObject({ token: "tok-2", status: { kind: "online" } });
        expect(settings().server!.deviceId).toBe("dev-2");
        expect(mockSecrets.get("server-token.srv_1")).toBe("tok-2");

        joined();
        mockSecrets.delete("server-token.srv_1");
        await session.connectServer();
        expect(fetched.filter(f => f.method === "POST")).toHaveLength(2);
        expect(state().status).toEqual({ kind: "online" });
    });

    it("keeps a token that failed for another reason", async () => {
        joined();
        routes["GET /api/devices"] = () => ({ status: 500 });
        await session.connectServer();
        expect(fetched.some(f => f.method === "POST")).toBe(false);
        expect(state()).toMatchObject({ token: "tok-0", status: { kind: "online" } });
    });

    it("retries an unreachable server, backing off up to a minute", async () => {
        jest.useFakeTimers();
        joined();
        ssh.native.connect.mockResolvedValue({ ok: false, kind: "unreachable", message: "No route", methods: [] });
        await session.connectServer();
        expect(state()).toMatchObject({ url: null, status: { kind: "offline", message: "No route" } });

        const delays = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000];
        for (const [i, delay] of delays.entries()) {
            await jest.advanceTimersByTimeAsync(delay - 1);
            expect(ssh.native.connect).toHaveBeenCalledTimes(i + 1);
            await jest.advanceTimersByTimeAsync(1);
            expect(ssh.native.connect).toHaveBeenCalledTimes(i + 2);
        }

        // Once it's back, the wait starts over.
        ssh.native.connect.mockResolvedValue({ ok: true, hostKey: "HOSTKEY", signIn: "deviceKey" });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(state().status).toEqual({ kind: "online" });
        ssh.native.connect.mockResolvedValue({ ok: false, kind: "other", message: "Hiccup", methods: [] });
        session.connectionLost();
        await jest.advanceTimersByTimeAsync(5_000);
        expect(state().status).toEqual({ kind: "offline", message: "Hiccup" });
    });

    it("doesn't retry a refused login or a changed identity", async () => {
        jest.useFakeTimers();
        for (const kind of ["authFailed", "hostKeyChanged"]) {
            joined();
            ssh.native.connect.mockResolvedValue({ ok: false, kind, message: kind, methods: [] });
            await session.connectServer();
            expect(state().status).toEqual({ kind: "offline", message: kind });
            await jest.advanceTimersByTimeAsync(120_000);
            expect(ssh.native.connect).toHaveBeenCalledTimes(1);
        }
    });

    it("says when the server is gone from the account", async () => {
        joined();
        execAnswers(() => ({ status: 1 }));
        await session.connectServer();
        expect(state().status).toMatchObject({ kind: "offline", message: expect.stringContaining("no longer on this account") });
    });

    it("refuses a different server on the same account", async () => {
        joined();
        routes["GET /api/health"] = () => ({ body: { ...HEALTH, serverId: "other" } });
        await session.connectServer();
        expect(state().status).toMatchObject({ kind: "offline", message: expect.stringContaining("A different server") });
        expect(state().url).toBeNull();
    });

    it("goes offline and retries after an unexpected failure", async () => {
        jest.useFakeTimers();
        joined();
        ssh.native.openTunnel.mockRejectedValueOnce(new Error("port in use"));
        await session.connectServer();
        expect(state().status).toEqual({ kind: "offline", message: "port in use" });
        await jest.advanceTimersByTimeAsync(5_000);
        expect(state().status).toEqual({ kind: "online" });
    });

    it("cancels a pending retry when connecting sooner", async () => {
        jest.useFakeTimers();
        joined();
        session.connectionLost("Dropped");
        expect(state().status).toEqual({ kind: "offline", message: "Dropped" });
        await session.connectServer();
        expect(ssh.native.connect).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(ssh.native.connect).toHaveBeenCalledTimes(1);
    });

    it("ignores a lost connection without a server", () => {
        load();
        session.connectionLost();
        expect(state().status).toEqual({ kind: "none" });
    });

    it("keeps one retry at a time", async () => {
        jest.useFakeTimers();
        joined();
        session.connectionLost();
        session.connectionLost();
        await jest.advanceTimersByTimeAsync(5_000);
        expect(ssh.native.connect).toHaveBeenCalledTimes(1);
    });

    it("starts connecting, follows SSH drops and returns to the app, and stops", async () => {
        joined();
        // After load(): the fresh module graph's react-native.
        const appListeners: ((state: string) => void)[] = [];
        const appRemove = jest.fn();
        jest.spyOn(require("react-native").AppState, "addEventListener").mockImplementation(((_: string, listener: (state: string) => void) => {
            appListeners.push(listener);
            return { remove: appRemove };
        }) as never);

        const stop = session.startSession();
        await flush();
        await flush();
        expect(state().status).toEqual({ kind: "online" });

        jest.useFakeTimers();
        ssh.disconnected("Closed by server");
        expect(state().status).toEqual({ kind: "offline", message: "Closed by server" });

        appListeners.forEach(l => l("background"));
        expect(ssh.native.connect).toHaveBeenCalledTimes(1);
        appListeners.forEach(l => l("active"));
        await jest.advanceTimersByTimeAsync(0);
        expect(ssh.native.connect).toHaveBeenCalledTimes(2);
        expect(state().status).toEqual({ kind: "online" });

        stop();
        expect(appRemove).toHaveBeenCalled();
        ssh.disconnected("Again");
        expect(state().status).toEqual({ kind: "online" });
    });
});

describe("signing out", () => {
    it("unpairs, forgets the token and the downloaded playlists", async () => {
        load({ server: CONNECTION, downloadedPlaylists: ["p1"] });
        mockSecrets.set("server-token.srv_1", "tok-0");
        session.useSession.setState({ url: "http://127.0.0.1:50000", token: "tok-0", status: { kind: "online" } });
        await session.signOut();
        expect(fetched).toEqual([expect.objectContaining({ method: "DELETE", auth: "Bearer tok-0" })]);
        expect(mockSecrets.has("server-token.srv_1")).toBe(false);
        expect(ssh.native.disconnect).toHaveBeenCalled();
        expect(settings()).toMatchObject({ server: null, downloadedPlaylists: [] });
        expect(state()).toEqual({ url: null, token: null, status: { kind: "none" }, setup: { phase: "idle" } });
    });

    it("signs out offline too, and stops retrying", async () => {
        jest.useFakeTimers();
        load({ server: CONNECTION });
        session.connectionLost();
        ssh.native.disconnect.mockRejectedValueOnce(new Error("not connected"));
        await session.signOut();
        expect(settings().server).toBeNull();
        await jest.advanceTimersByTimeAsync(60_000);
        expect(ssh.native.connect).not.toHaveBeenCalled();
    });

    it("does nothing without a server", async () => {
        load();
        await session.signOut();
        expect(ssh.native.disconnect).not.toHaveBeenCalled();
    });
});
