import { syncPlatform } from "@music/sync";
import { onOutboxChanged, readJson, storage, writeJson } from "./storage";

describe("storage", () => {
    it("reads and writes JSON, falling back when missing or broken", () => {
        expect(readJson("missing", { a: 1 })).toEqual({ a: 1 });
        writeJson("key", { b: 2 });
        expect(readJson("key", null)).toEqual({ b: 2 });
        storage.setItem("broken", "{");
        expect(readJson("broken", "fallback")).toBe("fallback");
        storage.removeItem("key");
        expect(storage.getItem("key")).toBeNull();
    });

    it("warns when it can't save", () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        writeJson("circular", circular);
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Couldn't save circular: /));
        warn.mockRestore();
    });

    it("gives the shared sync code this storage, UUIDs, and a hook for queued changes", () => {
        const platform = syncPlatform();
        expect(platform.storage).toBe(storage);
        expect(platform.uuid()).toMatch(/^uuid-\d+$/);

        const listener = jest.fn();
        const off = onOutboxChanged(listener);
        platform.onOutboxChanged!();
        expect(listener).toHaveBeenCalledTimes(1);
        off();
        platform.onOutboxChanged!();
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
