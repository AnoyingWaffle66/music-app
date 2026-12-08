import { create } from "zustand";
import type { OnlineSource } from "@music/shared-types";

export type SearchView = "library" | "online";

interface SearchStore {
    query: string;
    /** The tab the user picked; null follows the default (see SongsPage). */
    view: SearchView | null;
    /** The online source the user picked; null: Deezer, falling back to MusicBrainz. */
    onlineSource: OnlineSource | null;
    setQuery: (query: string) => void;
    setView: (view: SearchView) => void;
    setOnlineSource: (source: OnlineSource) => void;
}

// Module-level so the search survives switching pages.
export const useSearchStore = create<SearchStore>(set => ({
    query: "",
    view: null,
    onlineSource: null,
    // Clearing the search forgets the picked tab and source.
    setQuery: query => set(query.trim() ? { query } : { query, view: null, onlineSource: null }),
    setView: view => set({ view }),
    setOnlineSource: onlineSource => set({ onlineSource }),
}));
