import { describe, expect, it } from "vitest";
import { useSearchStore } from "./search-store";

describe("useSearchStore", () => {
    it("keeps the picked tab while searching and forgets it when cleared", () => {
        const { setQuery, setView } = useSearchStore.getState();
        setQuery("abba");
        setView("online");
        expect(useSearchStore.getState()).toMatchObject({ query: "abba", view: "online" });
        setQuery("abba gold");
        expect(useSearchStore.getState().view).toBe("online");
        setQuery("   ");
        expect(useSearchStore.getState()).toMatchObject({ query: "   ", view: null });
    });
});
