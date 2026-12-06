/**
 * A stand-in for the Tauri backend. Tests register command handlers with
 * `onInvoke` and fire backend events with `emitEvent`; `invoke` rejects
 * commands nobody handles, so a test sees exactly what the app asks for.
 */
import { vi } from "vitest";

type Handler = (args: Record<string, unknown> | undefined) => unknown;

const handlers = new Map<string, Handler>();
const listeners = new Map<string, Set<(event: { event: string; payload: unknown }) => void>>();

export const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const handler = handlers.get(command);
    if (!handler) throw new Error(`Unhandled Tauri command in test: ${command}`);
    return handler(args);
});

/** Handles `command`; a non-function value is returned as is. */
export function onInvoke(command: string, handler: Handler | unknown): void {
    handlers.set(command, typeof handler === "function" ? (handler as Handler) : () => handler);
}

/** Calls of `command`, as their argument objects. */
export function invokeCalls(command: string): (Record<string, unknown> | undefined)[] {
    return invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
}

export const listen = vi.fn(async (event: string, callback: (event: { event: string; payload: unknown }) => void) => {
    let set = listeners.get(event);
    if (!set) listeners.set(event, (set = new Set()));
    set.add(callback);
    return () => set.delete(callback);
});

export function emitEvent(event: string, payload?: unknown): void {
    for (const callback of [...(listeners.get(event) ?? [])]) callback({ event, payload });
}

export function listenerCount(event: string): number {
    return listeners.get(event)?.size ?? 0;
}

export const convertFileSrc = vi.fn((path: string, protocol = "asset") => `${protocol}://localhost/${encodeURIComponent(path)}`);

export const dialogOpen = vi.fn(async (): Promise<string | string[] | null> => null);
export const openUrl = vi.fn(async () => {});

export const currentWindow = {
    setFullscreen: vi.fn(async () => {}),
    isFullscreen: vi.fn(async () => false),
    setTitle: vi.fn(async () => {}),
    onFocusChanged: vi.fn(async () => () => {}),
    onCloseRequested: vi.fn(async () => () => {}),
    listen: vi.fn(async () => () => {}),
};

export function resetTauri(): void {
    handlers.clear();
    listeners.clear();
    invoke.mockClear();
    listen.mockClear();
    convertFileSrc.mockClear();
    dialogOpen.mockReset().mockResolvedValue(null);
    openUrl.mockClear();
}
