const mockClient = { history: jest.fn(async (_n: number) => [] as unknown[]) };
jest.mock("./session", () => ({
    serverClient: jest.fn(async () => mockClient),
    describeServerError: (error: unknown) => String((error as Error).message),
}));

let h: typeof import("./history");
beforeEach(() => {
    jest.resetModules();
    h = require("./history");
    mockClient.history.mockReset().mockResolvedValue([]);
});
afterEach(() => jest.useRealTimers());

describe("listening history", () => {
    it("loads the newest 200 plays", async () => {
        mockClient.history.mockResolvedValue([{ trackId: "a" }]);
        const loading = h.loadHistory();
        expect(h.useHistory.getState().status).toBe("loading");
        await loading;
        expect(mockClient.history).toHaveBeenCalledWith(200);
        expect(h.useHistory.getState()).toEqual({ plays: [{ trackId: "a" }], status: "ready", error: null });
    });

    it("keeps what it had when a reload fails, else shows the error", async () => {
        mockClient.history.mockRejectedValueOnce(new Error("offline"));
        await h.loadHistory();
        expect(h.useHistory.getState()).toMatchObject({ status: "error", error: "offline" });
        mockClient.history.mockResolvedValueOnce([{ trackId: "a" }]);
        await h.loadHistory();
        mockClient.history.mockRejectedValueOnce(new Error("offline"));
        await h.loadHistory();
        expect(h.useHistory.getState()).toMatchObject({ status: "ready", error: "offline", plays: [{ trackId: "a" }] });
    });

    it("reloads a moment after a history event, once it's been looked at", async () => {
        jest.useFakeTimers();
        h.refreshHistory();
        jest.advanceTimersByTime(5000);
        expect(mockClient.history).not.toHaveBeenCalled();
        await h.loadHistory();
        h.refreshHistory();
        h.refreshHistory();
        jest.advanceTimersByTime(2000);
        await Promise.resolve();
        expect(mockClient.history).toHaveBeenCalledTimes(2);
    });
});
