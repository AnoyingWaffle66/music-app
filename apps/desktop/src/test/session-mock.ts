import { vi, type Mock } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => any;
/** vi.fn with a nameable type (declaration emit can't name vi.fn's own). */
const fn = <T extends Fn>(impl: T): Mock<T> => vi.fn(impl);
import { create } from "zustand";

/**
 * A stand-in for server/server-session.ts: tests set `connected`, `client`
 * and the store's state. Use with
 * `vi.mock("…/server/server-session", () => sessionMock.module)`.
 */
export const sessionMock = (() => {
    const state = {
        connected: false,
        client: {} as Record<string, Mock<Fn>>,
    };
    const useServerSession = create(() => ({
        status: { kind: "none" } as { kind: string; message?: string; step?: string },
        connection: null as unknown,
        url: null as string | null,
        setup: { phase: "idle" } as { phase: string },
        info: null as unknown,
        devices: null as unknown,
        library: null as unknown,
        cacheUsage: null as unknown,
        error: null as string | null,
    }));
    const module = {
        isConnected: () => state.connected,
        serverClient: fn(async () => state.client),
        describeServerError: (error: unknown) => (error instanceof Error ? error.message : typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : String(error)),
        useServerSession,
        connectionLost: fn(() => {}),
        connectServer: fn(async () => true),
        refreshServer: fn(async () => {}),
        setUpServer: fn(async () => true),
        forgetServer: fn(async () => {}),
        renameThisDevice: fn(async () => true),
        removeOtherDevice: fn(async () => true),
        rescanServerLibrary: fn(async () => {}),
        changeServerLibraryDir: fn(async () => true),
        loadCacheUsage: fn(async () => {}),
        clearSongCache: fn(async () => {}),
        setCacheLimit: fn(async () => {}),
        setSongQuality: fn(async () => {}),
        applyCacheLimit: fn(async () => {}),
        applySongQuality: fn(async () => {}),
        syncActiveServer: fn(async () => {}),
        defaultDeviceName: fn(async () => "My PC"),
        stepLabel: (step: string) => `step:${step}`,
        isServerFolderPath: (path: string) => path.startsWith("/") || path.startsWith("~"),
    };
    return {
        state,
        module,
        reset() {
            state.connected = false;
            state.client = {};
            useServerSession.setState(useServerSession.getInitialState(), true);
            for (const value of Object.values(module)) if (typeof value === "function" && "mockClear" in value) (value as Mock).mockClear();
        },
    };
})();
