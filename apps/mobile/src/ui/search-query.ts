import { create } from "zustand";

export type SearchScope = "library" | "online";

/** The Songs tab's search: other screens set it ("Go to artist", "Find online"). */
interface SearchQueryState {
    query: string;
    scope: SearchScope;
    setQuery: (query: string) => void;
    setScope: (scope: SearchScope) => void;
}

export const useSearchQuery = create<SearchQueryState>(set => ({
    query: "",
    scope: "library",
    setQuery: query => set({ query }),
    setScope: scope => set({ scope }),
}));

/** Shows the Songs tab searching for `query`. */
export function searchFor(query: string, scope: SearchScope = "library"): void {
    useSearchQuery.setState({ query, scope });
}
