import type { OnlineTrack } from "@music/shared-types";

const mockSearch = jest.fn(async (_query: string, _source?: string | null): Promise<OnlineTrack[]> => []);
jest.mock("./local-online", () => ({ onlineSearch: (query: string, source: string | null) => mockSearch(query, source) }));
jest.mock("../server/session", () => ({
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

import { act, renderHook } from "@testing-library/react-native";
import { ApiError } from "@music/api-client";
import { CoreError } from "../../modules/music-core";
import { describeOnlineError, MIN_QUERY_LENGTH, useOnlineSearch } from "./online-search";

const result = (id: string) => ({ recordingId: id, title: id }) as OnlineTrack;
const apiOnline = (online: Record<string, unknown>) =>
    new ApiError("online", "Online failed", undefined, 502, { message: "Online failed", ...online } as never);

beforeEach(() => {
    jest.useFakeTimers();
    mockSearch.mockReset().mockImplementation(async (query, source) => [result(source ? `${source}:${query}` : query)]);
});
afterEach(() => jest.useRealTimers());

/** Each test searches its own words: results are cached across tests. */
async function search(query: string, enabled = true) {
    return renderHook(({ q, on, source = null }: { q: string; on: boolean; source?: "deezer" | "musicbrainz" | null }) => useOnlineSearch(q, on, source), {
        initialProps: { q: query, on: enabled } as { q: string; on: boolean; source?: "deezer" | "musicbrainz" | null },
    });
}

describe("describing errors", () => {
    it("words music-core's and the server's online errors", () => {
        expect(describeOnlineError(new CoreError("search", { kind: "cancelled" }))).toBe("Cancelled.");
        expect(describeOnlineError(new CoreError("search", { kind: "network", message: "No internet" }))).toBe("No internet");
        expect(describeOnlineError(apiOnline({ kind: "cancelled" }))).toBe("Cancelled.");
        expect(describeOnlineError(apiOnline({ kind: "busy", message: "Busy" }))).toBe("Busy");
        expect(describeOnlineError(apiOnline({ kind: "superseded" }))).toBe("Online failed");
        expect(describeOnlineError(new Error("plain"))).toBe("plain");
    });
});

describe("searching", () => {
    it("waits for typing to stop, then shows the results", async () => {
        const { result: hook } = await search("daft punk");
        expect(hook.current).toMatchObject({ active: true, results: [], pending: true, error: null });
        await act(() => jest.advanceTimersByTimeAsync(399));
        expect(mockSearch).not.toHaveBeenCalled();
        await act(() => jest.advanceTimersByTimeAsync(1));
        expect(mockSearch).toHaveBeenCalledWith("daft punk", null);
        expect(hook.current).toMatchObject({ results: [result("daft punk")], pending: false, error: null });
    });

    it("searches once typing stops, normalizing the query", async () => {
        const { result: hook, rerender } = await search("  Air  ");
        await act(() => jest.advanceTimersByTimeAsync(200));
        await rerender({ q: "Air  Supply ", on: true });
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(mockSearch.mock.calls).toEqual([["air supply", null]]);
        expect(hook.current.results).toEqual([result("air supply")]);
    });

    it("keeps the last results while the next search runs, then answers from its cache", async () => {
        const { result: hook, rerender } = await search("cache one");
        await act(() => jest.advanceTimersByTimeAsync(400));
        await rerender({ q: "cache two", on: true });
        expect(hook.current).toMatchObject({ results: [result("cache one")], pending: true });
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current.results).toEqual([result("cache two")]);

        await rerender({ q: "Cache One", on: true });
        expect(hook.current).toMatchObject({ results: [result("cache one")], pending: false });
        expect(mockSearch).toHaveBeenCalledTimes(2);
    });

    it("searches the picked source, dropping another source's results meanwhile, and caches each apart", async () => {
        const { result: hook, rerender } = await search("source one");
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current.results).toEqual([result("source one")]);
        await rerender({ q: "source one", on: true, source: "musicbrainz" });
        expect(hook.current).toMatchObject({ results: [], pending: true });
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(mockSearch).toHaveBeenLastCalledWith("source one", "musicbrainz");
        expect(hook.current.results).toEqual([result("musicbrainz:source one")]);
        // Within the same source, the last results stay while typing on.
        await rerender({ q: "source two", on: true, source: "musicbrainz" });
        expect(hook.current.results).toEqual([result("musicbrainz:source one")]);
        await act(() => jest.advanceTimersByTimeAsync(400));
        // Back to the first: from the cache.
        await rerender({ q: "source one", on: true });
        expect(hook.current).toMatchObject({ results: [result("source one")], pending: false });
        expect(mockSearch).toHaveBeenCalledTimes(3);
    });

    it("doesn't search short or disabled queries", async () => {
        expect(MIN_QUERY_LENGTH).toBe(2);
        const { result: hook, rerender } = await search("a");
        expect(hook.current).toMatchObject({ active: false, results: [], pending: false, error: null });
        await rerender({ q: "disabled", on: false });
        await act(() => jest.advanceTimersByTimeAsync(1000));
        expect(hook.current.active).toBe(false);
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it("drops results that came back after the query changed", async () => {
        let resolve!: (tracks: OnlineTrack[]) => void;
        mockSearch.mockImplementationOnce(() => new Promise(r => (resolve = r)));
        const { result: hook, rerender } = await search("slow one");
        await act(() => jest.advanceTimersByTimeAsync(400));
        await rerender({ q: "fast one", on: true });
        await act(async () => resolve([result("late")]));
        expect(hook.current.results).toEqual([]);
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current.results).toEqual([result("fast one")]);
    });

    it("shows an error for its own query, and retries", async () => {
        mockSearch.mockRejectedValueOnce(new CoreError("search", { kind: "network", message: "No internet" }));
        const { result: hook, rerender } = await search("error one");
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current).toMatchObject({ error: "No internet", pending: false });

        await act(async () => hook.current.retry());
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current).toMatchObject({ error: null, results: [result("error one")] });

        mockSearch.mockRejectedValueOnce(new Error("down"));
        await rerender({ q: "error two", on: true });
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current.error).toBe("down");
        // Typing on hides it until the next answer.
        await rerender({ q: "error three", on: true });
        expect(hook.current.error).toBeNull();
    });

    it("isn't an error when a newer search replaced it", async () => {
        mockSearch.mockRejectedValueOnce(new CoreError("search", { kind: "superseded" }));
        const { result: hook } = await search("superseded one");
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current.error).toBeNull();

        mockSearch.mockRejectedValueOnce(apiOnline({ kind: "superseded" }));
        const { result: other } = await search("superseded two");
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(other.current.error).toBeNull();
    });

    it("ignores an error that came back after the query changed", async () => {
        let reject!: (error: unknown) => void;
        mockSearch.mockImplementationOnce(() => new Promise((_, r) => (reject = r)));
        const { result: hook, rerender } = await search("stale error");
        await act(() => jest.advanceTimersByTimeAsync(400));
        await rerender({ q: "stale fine", on: true });
        await act(async () => reject(new Error("late")));
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(hook.current).toMatchObject({ error: null, results: [result("stale fine")] });
    });

    it("keeps at most 30 queries cached", async () => {
        const { rerender } = await search("fill 0");
        await act(() => jest.advanceTimersByTimeAsync(400));
        for (let i = 1; i <= 30; i++) {
            await rerender({ q: `fill ${i}`, on: true });
            await act(() => jest.advanceTimersByTimeAsync(400));
        }
        mockSearch.mockClear();
        // The oldest went; the one after it is still there.
        await rerender({ q: "fill 1", on: true });
        await rerender({ q: "fill 0", on: true });
        await act(() => jest.advanceTimersByTimeAsync(400));
        expect(mockSearch.mock.calls).toEqual([["fill 0", null]]);
    });
});
