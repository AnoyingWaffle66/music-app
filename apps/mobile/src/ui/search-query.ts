import { create } from "zustand";

export type SearchScope = "library" | "online";

/** The Songs tab's search: other screens set it ("Go to artist", "Find online"). */
interface SearchQueryState {
    query: string;
    scope: SearchScope;
    /** Counts requests to scroll the Songs list to the top. */
    toTop: number;
    setQuery: (query: string) => void;
    setScope: (scope: SearchScope) => void;
}

export const useSearchQuery = create<SearchQueryState>(set => ({
    query: "",
    scope: "library",
    toTop: 0,
    setQuery: query => set({ query }),
    setScope: scope => set({ scope }),
}));

/** Shows the Songs tab searching for `query`. */
export function searchFor(query: string, scope: SearchScope = "library"): void {
    useSearchQuery.setState({ query, scope });
}

/** Back to the top of the whole library, with the search cleared (tapping Songs again). */
export function showLibraryTop(): void {
    useSearchQuery.setState(state => ({ query: "", scope: "library", toTop: state.toTop + 1 }));
}
