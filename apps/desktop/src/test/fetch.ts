import { vi } from "vitest";

type Route = (body: unknown, url: URL) => unknown;

/**
 * A fake music server behind `fetch`: routes are "METHOD /path" → handler.
 * A handler's return value is sent as JSON; throw `httpError(...)` for an
 * error response, or `networkError()` to fail the request itself.
 */
export function fakeServerFetch(routes: Record<string, Route | unknown> = {}) {
    const table = new Map(Object.entries(routes));
    const calls: { method: string; path: string; body: unknown; headers: Record<string, string> }[] = [];

    const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
        const url = new URL(input);
        const method = init.method ?? "GET";
        const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, path: url.pathname + url.search, body, headers: (init.headers ?? {}) as Record<string, string> });

        const key = `${method} ${url.pathname}`;
        const route = table.get(key);
        if (!table.has(key)) return new Response(JSON.stringify({ error: { kind: "notFound", message: `No route ${method} ${url.pathname}` } }), { status: 404 });

        try {
            const result = typeof route === "function" ? await (route as Route)(body, url) : route;
            return new Response(result === undefined ? "" : JSON.stringify(result), { status: 200 });
        } catch (error) {
            if (error instanceof HttpError) return new Response(JSON.stringify({ error: { kind: error.kind, message: error.message } }), { status: error.status });
            throw error;
        }
    });

    vi.stubGlobal("fetch", fetchMock);

    return {
        fetch: fetchMock,
        calls,
        route(key: string, handler: Route | unknown) {
            table.set(key, handler);
        },
    };
}

export class HttpError extends Error {
    constructor(
        readonly status: number,
        readonly kind: string,
        message = kind
    ) {
        super(message);
    }
}

export const httpError = (status: number, kind: string, message?: string) => new HttpError(status, kind, message);

export function networkError(): never {
    throw new TypeError("Failed to fetch");
}

export const serverInfo = {
    serverId: "srv",
    name: "Home",
    version: "0.13.0",
    startedAt: 1,
    uptimeSeconds: 2,
    libraryPath: "/music",
    freeSpaceBytes: 100,
    trackCount: 3,
    defaultTrashPath: "/trash",
    boot: { listen: "127.0.0.1:4600", dataDir: "/d", databasePath: "/d/db", configPath: null, behindProxy: false },
};

export const libraryStatus = { libraryPath: "/music", scanning: false, trackCount: 3, scannedAt: 1, error: null };
