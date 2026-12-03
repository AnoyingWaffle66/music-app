import { create } from "zustand";

/** The Songs tab's search text: other screens set it ("Go to artist"). */
interface SearchQueryState {
    query: string;
    setQuery: (query: string) => void;
}

export const useSearchQuery = create<SearchQueryState>(set => ({
    query: "",
    setQuery: query => set({ query }),
}));
