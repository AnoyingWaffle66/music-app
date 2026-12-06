import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetStore } from "../test/fixtures";
import { loadHistory, refreshHistory, useHistoryStore } from "./history-store";

const history = vi.fn();
vi.mock("./server-session", () => ({
    serverClient: async () => ({ history }),
    describeServerError: (error: unknown) => `described ${error}`,
}));

beforeEach(() => {
    resetStore(useHistoryStore);
    history.mockReset();
});

describe("history store", () => {
    it("loads the latest plays", async () => {
        history.mockResolvedValue([{ trackId: "a", playedAt: "x", deviceName: null }]);
        const loading = loadHistory();
        expect(useHistoryStore.getState().status).toBe("loading");
        await loading;
        expect(history).toHaveBeenCalledWith(200);
        expect(useHistoryStore.getState()).toMatchObject({ status: "ready", plays: [{ trackId: "a" }], error: null });
        // Reloading keeps the list on screen.
        const again = loadHistory();
        expect(useHistoryStore.getState().status).toBe("ready");
        await again;
    });

    it("reports a failure", async () => {
        history.mockRejectedValue("down");
        await loadHistory();
        expect(useHistoryStore.getState()).toMatchObject({ status: "error", error: "described down" });
    });

    it("reloads after a play only once it has been looked at, at most every 2 seconds", async () => {
        vi.useFakeTimers();
        history.mockResolvedValue([]);
        refreshHistory();
        await vi.advanceTimersByTimeAsync(3000);
        expect(history).not.toHaveBeenCalled();

        useHistoryStore.setState({ status: "ready" });
        refreshHistory();
        refreshHistory();
        await vi.advanceTimersByTimeAsync(2000);
        expect(history).toHaveBeenCalledTimes(1);
    });
});
