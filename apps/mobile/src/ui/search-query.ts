import { create } from "zustand";
import type { OnlineSource } from "@music/shared-types";

export type SearchScope = "library" | "online";

/** The Songs tab's search: other screens set it ("Go to artist", "Find online"). */
interface SearchQueryState {
    query: string;
    scope: SearchScope;
    /** The online source the user picked; null: Deezer, falling back to MusicBrainz. */
    onlineSource: OnlineSource | null;
    /** Counts requests to scroll the Songs list to the top. */
    toTop: number;
    setQuery: (query: string) => void;
    setScope: (scope: SearchScope) => void;
    setOnlineSource: (source: OnlineSource) => void;
}

export const useSearchQuery = create<SearchQueryState>(set => ({
    query: "",
    scope: "library",
    onlineSource: null,
    toTop: 0,
    setQuery: query => set({ query }),
    setScope: scope => set({ scope }),
    setOnlineSource: onlineSource => set({ onlineSource }),
}));

/** Shows the Songs tab searching for `query`. */
export function searchFor(query: string, scope: SearchScope = "library"): void {
    useSearchQuery.setState({ query, scope });
}

/** Back to the top of the whole library, with the search cleared (tapping Songs again). */
export function showLibraryTop(): void {
    useSearchQuery.setState(state => ({ query: "", scope: "library", toTop: state.toTop + 1 }));
}
