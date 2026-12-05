import type { ReactNode } from "react";
import { useLibraryStore } from "../../stores/library-store";
import { navigate, type Page } from "../../stores/ui-store";
import "../../pages/songs/OnlineResults.css";
import "./PageTabs.css";

type TabbedPageName = "songs" | "history" | "playlists" | "albums" | "artists";

interface Tab {
    page: Page & { name: TabbedPageName };
    label: string;
}

const SONGS_TABS: Tab[] = [
    { page: { name: "songs" }, label: "Songs" },
    { page: { name: "history" }, label: "Recently played" },
];

const PLAYLISTS_TABS: Tab[] = [
    { page: { name: "playlists" }, label: "Playlists" },
    { page: { name: "albums" }, label: "Albums" },
    { page: { name: "artists" }, label: "Artists" },
];

/** The sidebar item each tabbed page sits under. */
export const SIDEBAR_GROUPS: Record<"songs" | "playlists", Page["name"][]> = {
    songs: SONGS_TABS.map(tab => tab.page.name),
    playlists: PLAYLISTS_TABS.map(tab => tab.page.name),
};

function tabsFor(name: Page["name"], fromServer: boolean): Tab[] | null {
    if (SIDEBAR_GROUPS.songs.includes(name)) {
        // Recently played is kept by the server; without one there's only Songs.
        if (!fromServer && name !== "history") return null;
        return SONGS_TABS;
    }

    if (SIDEBAR_GROUPS.playlists.includes(name)) return PLAYLISTS_TABS;

    return null;
}

/** Wraps a page with tabs to its sibling pages, e.g. Playlists · Albums · Artists. */
export function PageTabs({ page, children }: { page: Page; children: ReactNode }) {
    const fromServer = useLibraryStore(state => state.source === "server");
    const tabs = tabsFor(page.name, fromServer);

    if (!tabs) return <>{children}</>;

    return (
        <div className="tabbed-page">
            <div className="search-tabs tabbed-page__tabs" role="tablist" aria-label="Sections">
                {tabs.map(tab => (
                    <button
                        key={tab.page.name}
                        className="search-tab"
                        role="tab"
                        aria-selected={tab.page.name === page.name}
                        onClick={() => navigate(tab.page)}
                    >
                        {tab.label}
                    </button>
                ))}
            </div>
            <div className="tabbed-page__body">{children}</div>
        </div>
    );
}
