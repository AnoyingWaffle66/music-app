import type { ApiClient } from "@music/api-client";

/**
 * The server's live events (apps/server/src/events.rs) over its WebSocket:
 * sends the device token first, reconnects with backoff, and hands every
 * event to `onEvent`. What each event means is up to the app.
 */

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

export interface ServerEvent {
    type: string;
    payload?: unknown;
}

export interface ServerEventsOptions {
    /** Whether to stay connected (a server is set up and reachable). */
    wanted: () => boolean;
    client: () => Promise<ApiClient>;
    onEvent: (event: ServerEvent) => Promise<void> | void;
    /**
     * The socket closed. Resolve `true` to retry it, `false` when the
     * connection behind it is gone (the app reconnects that instead).
     */
    transportUp?: () => Promise<boolean>;
    /** Called when `transportUp` says the connection is gone. */
    onTransportLost?: () => void;
}

export class ServerEvents {
    private socket: WebSocket | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryDelay = RETRY_MIN_MS;
    /** Bumped on every (re)start, so a stale socket's events are ignored. */
    private generation = 0;
    /** This device's id, from the `ready` event. */
    deviceId: string | null = null;

    constructor(private readonly options: ServerEventsOptions) {}

    /** Connects when wanted; else disconnects. */
    start(): void {
        if (!this.options.wanted()) {
            this.stop();
            return;
        }
        void this.connect();
    }

    stop(): void {
        this.generation++;
        this.deviceId = null;

        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.retryDelay = RETRY_MIN_MS;

        const current = this.socket;
        this.socket = null;
        current?.close();
    }

    restart(): void {
        this.stop();
        this.start();
    }

    private scheduleRetry(): void {
        if (this.retryTimer || !this.options.wanted()) return;

        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            void this.connect();
        }, this.retryDelay);

        this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
    }

    private async connect(): Promise<void> {
        if (!this.options.wanted() || this.socket) return;

        const mine = ++this.generation;
        let url: string;
        let token: string | null;

        try {
            const client = await this.options.client();
            url = client.eventsUrl();
            token = client.deviceToken;
        } catch {
            this.scheduleRetry();
            return;
        }

        if (mine !== this.generation || !token) return;

        const ws = new WebSocket(url);
        this.socket = ws;

        ws.onopen = () => ws.send(JSON.stringify({ token }));

        ws.onmessage = message => {
            if (mine !== this.generation) return;

            let event: ServerEvent;
            try {
                event = JSON.parse(String(message.data)) as ServerEvent;
            } catch {
                return;
            }

            if (event.type === "ready") {
                this.deviceId = (event.payload as { deviceId?: string } | undefined)?.deviceId ?? null;
                this.retryDelay = RETRY_MIN_MS;
            }

            void Promise.resolve(this.options.onEvent(event)).catch(error => console.error(`Server event failed: ${error}`));
        };

        ws.onclose = () => {
            if (this.socket === ws) this.socket = null;
            if (mine !== this.generation) return;

            const check = this.options.transportUp ?? (() => Promise.resolve(true));
            void check()
                .catch(() => false)
                .then(up => {
                    if (mine !== this.generation) return;
                    if (up) this.scheduleRetry();
                    else this.options.onTransportLost?.();
                });
        };

        // An error is followed by close, which retries.
        ws.onerror = () => {};
    }
}
