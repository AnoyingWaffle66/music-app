import type { ApiClient } from "@music/api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerEvents, type ServerEventsOptions } from "./events";

class FakeSocket {
    static all: FakeSocket[] = [];
    sent: string[] = [];
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((m: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {
        FakeSocket.all.push(this);
    }
    send(data: string) {
        this.sent.push(data);
    }
    close() {
        this.closed = true;
    }
    // Test helpers
    open() {
        this.onopen?.();
    }
    receive(data: unknown) {
        this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
    }
    drop() {
        this.onerror?.();
        this.onclose?.();
    }
}

const last = () => FakeSocket.all.at(-1)!;
const client = (token: string | null = "tok") => ({ eventsUrl: () => "ws://h/api/events", deviceToken: token }) as unknown as ApiClient;

function events(overrides: Partial<ServerEventsOptions> = {}) {
    const onEvent = vi.fn();
    const options: ServerEventsOptions = { wanted: () => true, client: async () => client(), onEvent, ...overrides };
    return { events: new ServerEvents(options), onEvent };
}

beforeEach(() => {
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.useFakeTimers();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("ServerEvents", () => {
    it("connects, sends the token first and hands on events", async () => {
        const { events: e, onEvent } = events();
        e.start();
        await vi.runAllTimersAsync();
        expect(last().url).toBe("ws://h/api/events");
        last().open();
        expect(last().sent).toEqual([JSON.stringify({ token: "tok" })]);

        last().receive({ type: "ready", payload: { deviceId: "dev1" } });
        expect(e.deviceId).toBe("dev1");
        last().receive({ type: "ready" });
        expect(e.deviceId).toBeNull();
        last().receive({ type: "likes" });
        last().receive("not json");
        expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["ready", "ready", "likes"]);
    });

    it("logs a failing handler instead of throwing", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const { events: e } = events({ onEvent: () => Promise.reject(new Error("boom")) });
        e.start();
        await vi.runAllTimersAsync();
        last().receive({ type: "x" });
        await vi.runAllTimersAsync();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("boom"));
        error.mockRestore();
    });

    it("doesn't connect when not wanted, or without a token", async () => {
        const { events: e } = events({ wanted: () => false });
        e.start();
        await vi.runAllTimersAsync();
        expect(FakeSocket.all).toHaveLength(0);

        const { events: tokenless } = events({ client: async () => client(null) });
        tokenless.start();
        await vi.runAllTimersAsync();
        expect(FakeSocket.all).toHaveLength(0);
    });

    it("doesn't open a second socket while one is open", async () => {
        const { events: e } = events();
        e.start();
        await vi.runAllTimersAsync();
        e.start();
        await vi.runAllTimersAsync();
        expect(FakeSocket.all).toHaveLength(1);
    });

    it("retries with doubling backoff, reset by ready", async () => {
        const { events: e } = events();
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        last().drop();
        await vi.advanceTimersByTimeAsync(999);
        expect(FakeSocket.all).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(FakeSocket.all).toHaveLength(2);

        last().drop();
        await vi.advanceTimersByTimeAsync(1999);
        expect(FakeSocket.all).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(FakeSocket.all).toHaveLength(3);

        last().receive({ type: "ready", payload: { deviceId: "d" } });
        last().drop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(FakeSocket.all).toHaveLength(4);
    });

    it("caps the backoff at 30 seconds", async () => {
        const { events: e } = events();
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
            last().drop();
            const before = FakeSocket.all.length;
            await vi.advanceTimersByTimeAsync(delay);
            expect(FakeSocket.all.length).toBe(before + 1);
        }
    });

    it("retries when getting the client fails", async () => {
        const getClient = vi.fn().mockRejectedValueOnce(new Error("no tunnel")).mockResolvedValue(client());
        const { events: e } = events({ client: getClient });
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(FakeSocket.all).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(FakeSocket.all).toHaveLength(1);
    });

    it("hands a lost transport to the app instead of retrying", async () => {
        const onTransportLost = vi.fn();
        const { events: e } = events({ transportUp: async () => false, onTransportLost });
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        last().drop();
        await vi.advanceTimersByTimeAsync(5000);
        expect(onTransportLost).toHaveBeenCalledTimes(1);
        expect(FakeSocket.all).toHaveLength(1);
    });

    it("treats a failing transport check as lost", async () => {
        const onTransportLost = vi.fn();
        const { events: e } = events({ transportUp: () => Promise.reject(new Error("x")), onTransportLost });
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        last().drop();
        await vi.advanceTimersByTimeAsync(0);
        expect(onTransportLost).toHaveBeenCalled();
    });

    it("ignores a stopped socket's events and close", async () => {
        const { events: e, onEvent } = events();
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        const old = last();
        e.stop();
        expect(old.closed).toBe(true);
        old.receive({ type: "x" });
        old.drop();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onEvent).not.toHaveBeenCalled();
        expect(FakeSocket.all).toHaveLength(1);
    });

    it("stops a pending retry and restarts fresh", async () => {
        const { events: e } = events();
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        last().drop();
        await vi.advanceTimersByTimeAsync(0);
        e.restart();
        await vi.advanceTimersByTimeAsync(0);
        expect(FakeSocket.all).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(FakeSocket.all).toHaveLength(2);
    });

    it("stops when start is called while no longer wanted", async () => {
        let wanted = true;
        const { events: e } = events({ wanted: () => wanted });
        e.start();
        await vi.advanceTimersByTimeAsync(0);
        wanted = false;
        e.start();
        expect(last().closed).toBe(true);
        // A close after it's unwanted doesn't schedule a retry.
        last().drop();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(FakeSocket.all).toHaveLength(1);
    });

    it("drops a connection attempt superseded while getting the client", async () => {
        let resolve!: (c: ApiClient) => void;
        const { events: e } = events({ client: () => new Promise(r => (resolve = r)) });
        e.start();
        e.stop();
        resolve(client());
        await vi.advanceTimersByTimeAsync(0);
        expect(FakeSocket.all).toHaveLength(0);
    });
});
