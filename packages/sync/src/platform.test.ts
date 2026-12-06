import { describe, expect, it, vi } from "vitest";

describe("syncPlatform", () => {
    it("throws until configured, then returns the platform", async () => {
        vi.resetModules();
        const { configureSync, syncPlatform } = await import("./platform");
        expect(() => syncPlatform()).toThrow("call configureSync() first");
        const platform = { storage: localStorageLike(), uuid: () => "x" };
        configureSync(platform);
        expect(syncPlatform()).toBe(platform);
    });
});

function localStorageLike() {
    return { getItem: () => null, setItem: () => {}, removeItem: () => {} };
}
