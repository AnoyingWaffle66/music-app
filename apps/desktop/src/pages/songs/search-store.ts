import { create } from "zustand";

export type SearchView = "library" | "online";

interface SearchStore {
    query: string;
    /** The tab the user picked; null follows the default (see SongsPage). */
    view: SearchView | null;
    setQuery: (query: string) => void;
    setView: (view: SearchView) => void;
}

// Module-level so the search survives switching pages.
export const useSearchStore = create<SearchStore>(set => ({
    query: "",
    view: null,
    // Clearing the search forgets the picked tab.
    setQuery: query => set(query.trim() ? { query } : { query, view: null }),
    setView: view => set({ view }),
}));
