/**
 * The app's own native modules (modules/music-core and modules/music-ssh),
 * behind `requireNativeModule`. The JS wrappers in modules/ run for real;
 * tests answer music-core calls through `core.handle(method, fn)`.
 */

type Listener = (event: never) => void;

function emitter() {
    const listeners = new Map<string, Set<Listener>>();
    return {
        addListener(event: string, listener: Listener) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event)!.add(listener);
            return { remove: () => listeners.get(event)!.delete(listener) };
        },
        emit(event: string, payload: unknown) {
            listeners.get(event)?.forEach(listener => (listener as (e: unknown) => void)(payload));
        },
        listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
        clear: () => listeners.clear(),
    };
}

type Handler = (args: Record<string, unknown>) => unknown;

function makeCore() {
    const events = emitter();
    const handlers = new Map<string, Handler>();
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const native = {
        start: jest.fn(async () => JSON.stringify({ ok: null })),
        call: jest.fn(async (method: string, args: string) => {
            const parsed = JSON.parse(args) as Record<string, unknown>;
            calls.push({ method, args: parsed });
            const handler = handlers.get(method);
            if (!handler) return JSON.stringify({ err: { kind: "other", message: `No handler for ${method}` } });
            try {
                const value = await handler(parsed);
                return JSON.stringify({ ok: value ?? null });
            } catch (error) {
                return JSON.stringify({ err: error instanceof Error ? error.message : error });
            }
        }),
        updateYtDlp: jest.fn(async () => null as string | null),
        defaultMusicFolder: jest.fn(() => "/storage/emulated/0/Music"),
        getAudioPermission: jest.fn(async () => ({ granted: true, canAskAgain: true, status: "granted" })),
        requestAudioPermission: jest.fn(async () => ({ granted: true, canAskAgain: true, status: "granted" })),
        canWriteFolder: jest.fn(async () => true),
        hasAllFilesAccess: jest.fn(() => true),
        requestAllFilesAccess: jest.fn(async () => true),
        scanFiles: jest.fn(async (paths: string[]) => paths.map(() => "content://media/1" as string | null)),
        trash: jest.fn(async (paths: string[]) => paths.map((_, i) => `content://trash/${i}`) as string[] | null),
        untrash: jest.fn(async () => true),
        setPeerDiscovery: jest.fn(),
        addListener: events.addListener,
    };
    return {
        native,
        calls,
        /** Answers `method` (a thrown value becomes music-core's `err`). */
        handle(method: string, handler: Handler) {
            handlers.set(method, handler);
        },
        callsOf: (method: string) => calls.filter(c => c.method === method).map(c => c.args),
        emit: (event: "onDownload" | "onRedownload", payload: unknown) => events.emit(event, { json: JSON.stringify(payload) }),
        emitPeer: (name: string, payload: unknown) => events.emit("onPeer", { name, json: JSON.stringify(payload) }),
        listenerCount: events.listenerCount,
        reset() {
            handlers.clear();
            calls.length = 0;
            events.clear();
            Object.values(native).forEach(fn => (fn as jest.Mock).mockClear?.());
        },
    };
}

function makeSsh() {
    const events = emitter();
    const native = {
        generateDeviceKey: jest.fn((comment: string) => ({ deviceKey: "PRIVATE", authorizedKey: `ssh-ed25519 AAA ${comment}` })),
        authorizedKey: jest.fn((_key: string, comment: string) => `ssh-ed25519 AAA ${comment}`),
        connect: jest.fn(async (_options: unknown) => ({ ok: true, hostKey: "HOSTKEY", signIn: "deviceKey" }) as unknown),
        exec: jest.fn(async (_command: string, _stdin: string | null) => ({ status: 0, stdout: "", stderr: "" })),
        openTunnel: jest.fn(async () => 50000),
        downloadSong: jest.fn(async (_url: string, _headers: unknown, _part: string, _target: string) => ({ handle: "h1", streamUrl: "http://127.0.0.1:9/s" as string | null })),
        songDownloaded: jest.fn(async (_handle: string) => {}),
        isConnected: jest.fn(() => true),
        disconnect: jest.fn(async () => {}),
        addListener: events.addListener,
    };
    return {
        native,
        disconnected: (message: string) => events.emit("onDisconnected", { message }),
        reset() {
            events.clear();
            Object.values(native).forEach(fn => (fn as jest.Mock).mockClear?.());
        },
    };
}

export const core = makeCore();
export const ssh = makeSsh();
