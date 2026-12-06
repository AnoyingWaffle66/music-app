import { vi } from "vitest";
import { create } from "zustand";

/**
 * A stand-in for server/server-session.ts: tests set `connected`, `client`
 * and the store's state. Use with
 * `vi.mock("…/server/server-session", () => sessionMock.module)`.
 */
export const sessionMock = (() => {
    const state = {
        connected: false,
        client: {} as Record<string, ReturnType<typeof vi.fn>>,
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
        serverClient: vi.fn(async () => state.client),
        describeServerError: (error: unknown) => (error instanceof Error ? error.message : typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : String(error)),
        useServerSession,
        connectionLost: vi.fn(),
        connectServer: vi.fn(async () => true),
        refreshServer: vi.fn(async () => {}),
        setUpServer: vi.fn(async () => true),
        forgetServer: vi.fn(async () => {}),
        renameThisDevice: vi.fn(async () => true),
        removeOtherDevice: vi.fn(async () => true),
        rescanServerLibrary: vi.fn(async () => {}),
        changeServerLibraryDir: vi.fn(async () => true),
        loadCacheUsage: vi.fn(async () => {}),
        clearSongCache: vi.fn(async () => {}),
        setCacheLimit: vi.fn(async () => {}),
        setSongQuality: vi.fn(async () => {}),
        applyCacheLimit: vi.fn(async () => {}),
        applySongQuality: vi.fn(async () => {}),
        syncActiveServer: vi.fn(async () => {}),
        defaultDeviceName: vi.fn(async () => "My PC"),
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
            for (const value of Object.values(module)) if (typeof value === "function" && "mockClear" in value) (value as ReturnType<typeof vi.fn>).mockClear();
        },
    };
})();
