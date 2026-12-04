import { useCallback, useDeferredValue, useEffect, useMemo, useRef } from "react";
import type { Track } from "@music/shared-types";
import { FolderIcon, SearchIcon } from "../../components/icons/icons";
import { LibraryScanBars } from "../../components/library-scan/LibraryScanBars";
import { TrackList, type TrackListRow } from "../../components/track-list/TrackList";
import { usePlayback } from "../../playback-context";
import { useLibraryStore } from "../../stores/library-store";
import { useNavigationStore } from "../../stores/ui-store";
import { getTrackMenuItems } from "../../track-actions";
import { ALL_SONGS_SOURCE, SEARCH_SOURCE } from "../../playback-sources";
import { pluralize } from "../../format";
import { useOnlineSearch } from "../../online/use-online-search";
import { OnlineResults } from "./OnlineResults";
import { ShufflePlayButton } from "../../components/shuffle-play/ShufflePlayButton";
import { RedownloadList } from "./RedownloadList";
import { deleteMenuItem, redownloadMenuItem } from "../../track-edit-actions";
import { forgetMenuItem, restoreMenuItem, searchOnlineMenuItem } from "../../deleted-song-actions";
import { useDeletedSongsStore } from "../../stores/deleted-songs-store";
import { useSearchStore, type SearchView } from "./search-store";
import "../pages.css";

function matches(track: Track, terms: string[]): boolean {
    const haystack = [track.title, track.artist, track.album]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();

    return terms.every(term => haystack.includes(term));
}

export function SongsPage() {
    const { actions } = usePlayback();
    const tracks = useLibraryStore(state => state.tracks);
    const deletedSongs = useDeletedSongsStore(state => state.songs);
    const status = useLibraryStore(state => state.status);
    const musicFolder = useLibraryStore(state => state.musicFolder);
    const source = useLibraryStore(state => state.source);
    const offline = useLibraryStore(state => state.offline);
    const loadError = useLibraryStore(state => state.error);
    const fromServer = source === "server";
    const scanning = status === "scanning";
    const loadingSongs = scanning && tracks.length === 0;
    const selectMusicFolder = useLibraryStore(state => state.selectMusicFolder);
    const query = useSearchStore(state => state.query);
    const setQuery = useSearchStore(state => state.setQuery);
    const pickedView = useSearchStore(state => state.view);
    const setView = useSearchStore(state => state.setView);
    const online = useOnlineSearch(query);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const searchFocusPending = useNavigationStore(state => state.searchFocusPending);

    // Ctrl+F / F3 from anywhere lands here.
    useEffect(() => {
        if (!searchFocusPending) return;

        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        useNavigationStore.setState({ searchFocusPending: false });
    }, [searchFocusPending]);

    // Filtering thousands of tracks on every keystroke would make typing lag;
    // the deferred value lets React render the input first.
    const deferredQuery = useDeferredValue(query);
    const isSearching = deferredQuery.trim().length > 0;

    const terms = useMemo(
        () => deferredQuery.toLowerCase().split(/\s+/).filter(Boolean),
        [deferredQuery]
    );

    const filtered = useMemo(
        () => (terms.length > 0 ? tracks.filter(track => matches(track, terms)) : tracks),
        [tracks, terms]
    );

    const filteredDeleted = useMemo(
        () => {
            if (loadingSongs) return [];
            return terms.length > 0 ? deletedSongs.filter(song => matches(song, terms)) : deletedSongs;
        },
        [deletedSongs, loadingSongs, terms]
    );

    // Deleted songs (newest first) follow the library, under their own heading.
    const rows = useMemo<TrackListRow[]>(() => {
        const library: TrackListRow[] = filtered.map(track => ({ key: track.id, track }));

        if (filteredDeleted.length === 0) return library;

        return [
            ...library,
            { key: "deleted-songs-heading", track: null, heading: "Deleted songs" },
            ...filteredDeleted.map(song => ({ key: `deleted:${song.id}`, track: null, deleted: song })),
        ];
    }, [filtered, filteredDeleted]);

    // A searched song plays on its own; from the full list, the rest of the
    // library follows it.
    const play = useCallback(
        (index: number) => {
            const track = filtered[index];

            if (!track) return;

            if (isSearching) {
                actions.library.playTracks(SEARCH_SOURCE, [track], 0);
            } else {
                actions.library.playTracks(ALL_SONGS_SOURCE, filtered, index);
            }
        },
        [actions, filtered, isSearching]
    );

    const getMenuItems = useCallback((row: TrackListRow) => {
        if (row.track) {
            return [
                ...getTrackMenuItems(row.track, actions.library),
                redownloadMenuItem(row.track),
                deleteMenuItem(row.track),
            ];
        }

        if (row.deleted) {
            return [restoreMenuItem(row.deleted), searchOnlineMenuItem(row.deleted), forgetMenuItem(row.deleted)];
        }

        return [];
    }, [actions]);

    // Library results first; jump to online when nothing local matches.
    const view: SearchView =
        pickedView ?? (filtered.length > 0 || !online.active ? "library" : "online");
    const showOnline = isSearching && online.active && view === "online";

    let onlineCount = "…";
    if (!online.pending) onlineCount = online.results.length.toLocaleString();

    let emptyMessage = "No songs match your search.";

    if (fromServer) {
        if (scanning) emptyMessage = "Loading the server's library…";
        else if (status === "error") emptyMessage = `Couldn't load the server's library: ${loadError}`;
        else if (tracks.length === 0) emptyMessage = "The server's library is empty. Songs you download, or put in the music folder, appear here.";
    } else if (!musicFolder) emptyMessage = "Choose a music folder to see your songs.";
    else if (scanning) emptyMessage = "Scanning your music folder…";
    else if (status === "error") emptyMessage = "Couldn't read your music folder.";
    else if (tracks.length === 0) emptyMessage = "No songs found in your music folder.";

    return (
        <div className="page">
            <header className="page__header">
                <div>
                    <h1 className="page__title">Songs</h1>
                    <p className="page__subtitle">
                        {isSearching
                            ? `${pluralize(filtered.length, "result")}`
                            : pluralize(tracks.length, "song")}
                        {filteredDeleted.length > 0 && ` · ${filteredDeleted.length.toLocaleString()} deleted`}
                        {fromServer && (offline ? " · server offline, saved songs only" : " · from the server")}
                    </p>
                </div>

                <div className="page__header-actions">
                    {!showOnline && (
                        <ShufflePlayButton
                            source={isSearching ? SEARCH_SOURCE : ALL_SONGS_SOURCE}
                            tracks={filtered}
                            title={isSearching ? "the results" : "all songs"}
                        />
                    )}

                    <label className="search-box">
                        <SearchIcon />
                        <input
                            ref={searchInputRef}
                            type="search"
                            placeholder="Search your library or online"
                            value={query}
                            onChange={event => setQuery(event.target.value)}
                            aria-label="Search songs"
                        />
                    </label>

                    {!fromServer && (
                        <button
                            className="button button--secondary page__icon-button"
                            disabled={scanning}
                            onClick={() => void selectMusicFolder()}
                            title={musicFolder ?? "Select music folder"}
                        >
                            <FolderIcon />
                            {musicFolder ? "Change folder" : "Select music folder"}
                        </button>
                    )}
                </div>
            </header>
            <LibraryScanBars />

            {isSearching && online.active && (
                <div className="search-tabs" role="tablist" aria-label="Search results">
                    <button
                        className="search-tab"
                        role="tab"
                        aria-selected={view === "library"}
                        onClick={() => setView("library")}
                    >
                        In your library
                        <span className="search-tab__count">{filtered.length.toLocaleString()}</span>
                    </button>
                    <button
                        className="search-tab"
                        role="tab"
                        aria-selected={view === "online"}
                        onClick={() => setView("online")}
                    >
                        Online
                        <span className="search-tab__count">{onlineCount}</span>
                    </button>
                </div>
            )}

            {!showOnline && <RedownloadList />}

            {showOnline ? (
                <OnlineResults search={online} />
            ) : (
                <TrackList
                    rows={rows}
                    emptyMessage={emptyMessage}
                    onPlay={play}
                    getMenuItems={getMenuItems}
                />
            )}
        </div>
    );
}
