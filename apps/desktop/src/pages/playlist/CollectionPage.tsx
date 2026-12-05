import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PlaybackSource, Track } from "@music/shared-types";
import {
    ContextMenu,
    useMenuAnchor,
    type ContextMenuItem,
} from "../../components/context-menu/ContextMenu";
import { LikedSongsCover, PlaylistCover } from "../../components/playlist-cover/PlaylistCover";
import { MoreIcon, PlayFilledIcon } from "../../components/icons/icons";
import { TrackList, type TrackListRow } from "../../components/track-list/TrackList";
import { ShufflePlayButton } from "../../components/shuffle-play/ShufflePlayButton";
import { formatTotalDuration, pluralize } from "../../format";
import { usePlayback } from "../../playback-context";
import { HISTORY_SOURCE, LIKED_SONGS_SOURCE, playlistSource } from "../../playback-sources";
import { loadHistory, useHistoryStore } from "../../server/history-store";
import { DownloadIcon, HistoryIcon } from "../../components/icons/icons";
import {
    LIKED_DOWNLOAD_ID,
    toggleDownload,
    useIsDownloaded,
    useOfflineStore,
} from "../../server/offline-playlists";
import {
    moveLikedSong,
    movePlaylistEntry,
    removeFromPlaylist,
    renamePlaylist,
    setLiked,
    useCollectionsStore,
    usePlaylist,
} from "../../stores/collections-store";
import { deletePlaylistWithConfirm } from "../../playlist-actions";
import { useLibraryStore } from "../../stores/library-store";
import { useDeletedSongsStore, type DeletedSong } from "../../stores/deleted-songs-store";
import { getTrackMenuItems } from "../../track-actions";
import { deleteMenuItem } from "../../track-edit-actions";
import { restoreMenuItem, searchOnlineMenuItem } from "../../deleted-song-actions";
import { visibleToFullIndex } from "@music/sync";
import { FilterBox, useFilter } from "../../components/filter-box/FilterBox";
import { useNavigationStore } from "../../stores/ui-store";
import "../pages.css";

/**
 * Plays only the available rows; `index` is a row index, so it is mapped to
 * its position among the playable tracks.
 */
function playableFrom(rows: TrackListRow[], index: number) {
    const tracks: Track[] = [];
    let startIndex = 0;

    rows.forEach((row, i) => {
        if (!row.track) return;
        if (i === index) startIndex = tracks.length;
        tracks.push(row.track);
    });

    return { tracks, startIndex };
}

const DELETED_HEADING_KEY = "deleted-songs-heading";

/**
 * Moves deleted songs out of the list into a "Deleted songs" section at the
 * bottom. Their entries keep their places in the saved order, so a song
 * downloaded again reappears where it was. `mainCount` is the number of rows
 * before that section.
 */
function withDeletedSection(rows: TrackListRow[]): { rows: TrackListRow[]; mainCount: number } {
    const main = rows.filter(row => !row.deleted);

    if (main.length === rows.length) return { rows, mainCount: rows.length };

    const deleted = rows.filter(row => row.deleted);

    return {
        rows: [...main, { key: DELETED_HEADING_KEY, track: null, heading: "Deleted songs" }, ...deleted],
        mainCount: main.length,
    };
}

/** A row for `trackId`: the library track, or else what's known of it if it was deleted. */
function rowFor(
    key: string,
    trackId: string,
    byId: Map<string, Track>,
    deletedById: Map<string, DeletedSong>
): TrackListRow {
    const track = byId.get(trackId) ?? null;
    const deleted = track ? undefined : deletedById.get(trackId);

    return { key, track, ...(deleted ? { deleted } : {}) };
}

/** Menu entries for a deleted song. */
function deletedSongMenuItems(song: DeletedSong): ContextMenuItem[] {
    return [restoreMenuItem(song), searchOnlineMenuItem(song)];
}

interface CollectionViewProps {
    kind: string;
    title: string;
    /** Under the title, before the song count (e.g. an album's artist and year). */
    byline?: React.ReactNode;
    /**
     * Between the header and the songs (e.g. an artist's albums). It scrolls
     * away under the header together with the songs, and `listHeading`
     * then sticks under the header.
     */
    children?: React.ReactNode;
    /** A heading right above the songs, with `children`. */
    listHeading?: string;
    cover: React.ReactNode;
    rows: TrackListRow[];
    source: PlaybackSource;
    emptyMessage: string;
    extraMenuItems: (row: TrackListRow) => ContextMenuItem[];
    headerMenu?: { label: string; onSelect: () => void }[];
    /** Makes the title click-to-edit and adds "Rename" to the header menu. */
    onRename?: (name: string) => void;
    onReorder?: (from: number, to: number) => void;
    /** Rows before the "Deleted songs" section; only these can be reordered. */
    mainCount: number;
    /** Offers "Download" (keep its songs on this device), with a server. */
    downloadId?: string;
    /** Shows a box that filters the songs (Ctrl+F focuses it). */
    filterable?: boolean;
}

const rowText = (row: TrackListRow) =>
    row.track ? `${row.track.title} ${row.track.artist ?? ""} ${row.track.album ?? ""}` : "";

/** Keeps a playlist's songs on this device, to play without a connection. */
function DownloadToggle({ id, title }: { id: string; title: string }) {
    const downloaded = useIsDownloaded(id);
    const progress = useOfflineStore(state => state.progress);
    const fromServer = useLibraryStore(state => state.source === "server");

    if (!fromServer) return null;

    return (
        <button
            className={`button button--secondary collection-header__download ${downloaded ? "collection-header__download--on" : ""}`}
            onClick={() => toggleDownload(id)}
            aria-pressed={downloaded}
            title={
                downloaded
                    ? `${title} plays without a connection. Click to stop keeping its songs on this device.`
                    : `Keep ${title}'s songs on this device, to play without a connection`
            }
        >
            <DownloadIcon />
            {downloaded ? (progress ? `Downloading ${progress.done}/${progress.total}` : "Downloaded") : "Download"}
        </button>
    );
}

/**
 * The page title, which turns into a text field when clicked (if renaming is
 * allowed). Enter or clicking away saves; Escape cancels; an empty name is
 * discarded.
 */
function EditableTitle({
    title,
    editing,
    setEditing,
    onRename,
}: {
    title: string;
    editing: boolean;
    setEditing: (editing: boolean) => void;
    onRename?: (name: string) => void;
}) {
    const [draft, setDraft] = useState(title);

    if (!onRename) {
        return <h1 className="collection-header__title">{title}</h1>;
    }

    if (!editing) {
        return (
            <h1 className="collection-header__title">
                <button
                    className="collection-header__title-button"
                    onClick={() => {
                        setDraft(title);
                        setEditing(true);
                    }}
                    title="Rename playlist"
                >
                    {title}
                </button>
            </h1>
        );
    }

    const commit = () => {
        const name = draft.trim();

        setEditing(false);
        if (name && name !== title) onRename(name);
    };

    return (
        <input
            className="collection-header__title collection-header__title-input"
            value={draft}
            maxLength={100}
            aria-label="Playlist name"
            autoFocus
            onFocus={event => event.currentTarget.select()}
            onChange={event => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={event => {
                if (event.key === "Enter") {
                    event.currentTarget.blur();
                } else if (event.key === "Escape") {
                    // Stop the page from treating this as a global Escape.
                    event.stopPropagation();
                    setDraft(title);
                    setEditing(false);
                }
            }}
        />
    );
}

export function CollectionView({
    kind,
    title,
    byline,
    children,
    listHeading,
    cover,
    rows,
    source,
    emptyMessage,
    extraMenuItems,
    headerMenu,
    onRename,
    onReorder,
    mainCount,
    downloadId,
    filterable,
}: CollectionViewProps) {
    const { actions } = usePlayback();
    const filterInput = useRef<HTMLInputElement>(null);
    const { filter, setFilter, shown, filtering } = useFilter(rows, rowText);
    // Songs that match; headings and unavailable rows go while filtering.
    const visibleRows = useMemo(
        () => (filterable && filtering ? shown.filter(row => row.track !== null) : rows),
        [filterable, filtering, shown, rows]
    );

    // Ctrl+F on this page.
    const searchFocusPending = useNavigationStore(state => state.searchFocusPending);
    useEffect(() => {
        if (!filterable || !searchFocusPending) return;
        filterInput.current?.focus();
        filterInput.current?.select();
        useNavigationStore.setState({ searchFocusPending: false });
    }, [filterable, searchFocusPending]);
    const menu = useMenuAnchor();
    const [editingTitle, setEditingTitle] = useState(false);
    const scrollRef = useRef<HTMLDivElement>(null);

    const menuItems = [
        ...(onRename ? [{ label: "Rename", onSelect: () => setEditingTitle(true) }] : []),
        ...(headerMenu ?? []),
    ];

    const available = rows.filter(row => row.track !== null);
    const totalSeconds = available.reduce((sum, row) => sum + (row.track?.duration ?? 0), 0);
    const songCount = rows.filter(row => row.heading === undefined).length;
    const deletedCount = rows.filter(row => row.deleted).length;
    const unavailableCount = songCount - available.length - deletedCount;

    const play = useCallback(
        (index: number) => {
            const { tracks, startIndex } = playableFrom(visibleRows, index);
            actions.library.playTracks(source, tracks, startIndex);
        },
        [actions, visibleRows, source]
    );

    const playFirst = () => play(visibleRows.findIndex(row => row.track !== null));
    const playableTracks = useMemo(() => visibleRows.flatMap(row => row.track ?? []), [visibleRows]);
    // Dragging works on the whole list only.
    const reorder = filterable && filtering ? undefined : onReorder;
    const emptyShown = filterable && filtering ? `No songs match “${filter.trim()}”.` : emptyMessage;

    const getMenuItems = useCallback(
        (row: TrackListRow) => [
            ...(row.track ? getTrackMenuItems(row.track, actions.library) : []),
            ...(row.deleted ? deletedSongMenuItems(row.deleted) : []),
            ...extraMenuItems(row),
            ...(row.track ? [deleteMenuItem(row.track)] : []),
        ],
        [actions, extraMenuItems]
    );

    return (
        <div className="page">
            <header className="collection-header" onContextMenu={menu.openAtCursor}>
                {cover}

                <div className="collection-header__info">
                    <span className="collection-header__kind">{kind}</span>
                    <EditableTitle
                        title={title}
                        editing={editingTitle}
                        setEditing={setEditingTitle}
                        onRename={onRename}
                    />
                    <span className="page__subtitle">
                        {byline}
                        {pluralize(songCount, "song")}
                        {totalSeconds > 0 && ` · ${formatTotalDuration(totalSeconds)}`}
                        {deletedCount > 0 && ` · ${deletedCount} deleted`}
                        {unavailableCount > 0 && ` · ${unavailableCount} unavailable`}
                    </span>

                    <div className="collection-header__actions">
                        <button
                            className="play-button"
                            onClick={playFirst}
                            disabled={available.length === 0}
                            title={`Play ${title}`}
                            aria-label={`Play ${title}`}
                        >
                            <PlayFilledIcon />
                        </button>

                        <ShufflePlayButton source={source} tracks={playableTracks} title={title} />

                        {downloadId && <DownloadToggle id={downloadId} title={title} />}

                        {menuItems.length > 0 && (
                            <button
                                className="track-list__more-button collection-header__more"
                                onClick={event => menu.toggleFrom(event.currentTarget)}
                                title="More options"
                                aria-label={`More options for ${title}`}
                                aria-haspopup="menu"
                                aria-expanded={menu.anchor !== null}
                            >
                                <MoreIcon />
                            </button>
                        )}

                        {filterable && rows.length > 0 && (
                            <FilterBox
                                value={filter}
                                onChange={setFilter}
                                label={`Search in ${title}`}
                                inputRef={filterInput}
                                className="collection-header__filter"
                            />
                        )}
                    </div>
                </div>
            </header>

            {children ? (
                // One scroll area for both, so a scroll gesture flows from
                // one into the other; the heading and the list's column
                // headings stick under the page header.
                <div ref={scrollRef} className="collection-scroll">
                    <div className="collection-scroll__above">{children}</div>
                    {listHeading && <h2 className="collection-scroll__heading">{listHeading}</h2>}
                    <TrackList
                        rows={visibleRows}
                        emptyMessage={emptyShown}
                        onPlay={play}
                        getMenuItems={getMenuItems}
                        onReorder={reorder}
                        reorderableCount={mainCount}
                        scrollParentRef={scrollRef}
                    />
                </div>
            ) : (
                <TrackList
                    rows={visibleRows}
                    emptyMessage={emptyShown}
                    onPlay={play}
                    getMenuItems={getMenuItems}
                    onReorder={reorder}
                    reorderableCount={mainCount}
                />
            )}

            {menu.anchor && (
                <ContextMenu
                    anchor={menu.anchor}
                    items={
                        // Right-clicking the header also offers Play; the
                        // button sits right next to the play button already.
                        menu.anchor instanceof HTMLElement
                            ? menuItems
                            : [
                                  {
                                      label: "Play",
                                      onSelect: playFirst,
                                      disabled: available.length === 0,
                                  },
                                  ...menuItems,
                              ]
                    }
                    onClose={menu.close}
                />
            )}
        </div>
    );
}

/** "Add to queue" for a collection's header menu: its available songs, in order. */
function useAddToQueueItem(rows: TrackListRow[]) {
    const { actions } = usePlayback();

    return {
        label: "Add to queue",
        onSelect: () => rows.forEach(row => row.track && actions.library.addToQueue(row.track)),
    };
}

export function PlaylistPage({ playlistId }: { playlistId: string }) {
    const playlist = usePlaylist(playlistId);
    const byId = useLibraryStore(state => state.byId);
    const deletedById = useDeletedSongsStore(state => state.byId);

    const { rows, mainCount } = useMemo(
        () =>
            withDeletedSection(
                playlist?.entries.map(entry => ({
                    ...rowFor(entry.entryId, entry.trackId, byId, deletedById),
                    entryId: entry.entryId,
                })) ?? []
            ),
        [playlist, byId, deletedById]
    );
    const addToQueue = useAddToQueueItem(rows);

    /**
     * Moves an entry to `to` among the rows shown above "Deleted songs";
     * deleted entries keep their places in the saved order.
     */
    const moveVisible = useCallback(
        (entryId: string, to: number) => {
            if (!playlist) return;

            const visibleIds = rows.slice(0, mainCount).flatMap(row => row.entryId ?? []);
            const toIndex = visibleToFullIndex(playlist.entries, visibleIds, entryId, to);

            void movePlaylistEntry(playlistId, entryId, toIndex);
        },
        [playlist, playlistId, rows, mainCount]
    );

    // Menu equivalents of drag-to-reorder, so reordering also works from the
    // keyboard.
    const extraMenuItems = useCallback(
        (row: TrackListRow) => {
            const entryId = row.entryId;

            if (!entryId) return [];

            const remove = {
                label: "Remove from this playlist",
                onSelect: () => void removeFromPlaylist(playlistId, entryId),
            };

            // Deleted songs aren't reordered; they go back where they were.
            if (row.deleted) return [remove];

            const index = rows.findIndex(r => r.key === row.key);
            const last = mainCount - 1;
            const move = (to: number) => () => moveVisible(entryId, to);

            return [
                { label: "Move up", onSelect: move(index - 1), disabled: index <= 0 },
                { label: "Move down", onSelect: move(index + 1), disabled: index >= last },
                {
                    label: "Remove from this playlist",
                    onSelect: () => void removeFromPlaylist(playlistId, entryId),
                },
            ];
        },
        [playlistId, rows, mainCount, moveVisible]
    );

    const reorder = useCallback(
        (from: number, to: number) => {
            const entryId = from < mainCount ? rows[from]?.entryId : undefined;

            if (entryId) moveVisible(entryId, to);
        },
        [rows, mainCount, moveVisible]
    );

    const rename = useCallback(
        (name: string) => void renamePlaylist(playlistId, name),
        [playlistId]
    );

    if (!playlist) {
        return (
            <div className="page">
                <p className="page__subtitle">This playlist no longer exists.</p>
            </div>
        );
    }

    return (
        <CollectionView
            kind="Playlist"
            title={playlist.name}
            cover={<PlaylistCover playlist={playlist} size={168} className="collection-header__cover" />}
            rows={rows}
            source={playlistSource(playlist)}
            downloadId={playlist.id}
            emptyMessage="This playlist is empty. Add songs from the Songs page."
            extraMenuItems={extraMenuItems}
            onRename={rename}
            onReorder={reorder}
            mainCount={mainCount}
            filterable
            headerMenu={[
                addToQueue,
                { label: "Delete", onSelect: () => void deletePlaylistWithConfirm(playlist) },
            ]}
        />
    );
}

export function LikedSongsPage() {
    const likedTracks = useCollectionsStore(state => state.likedTracks);
    const byId = useLibraryStore(state => state.byId);
    const deletedById = useDeletedSongsStore(state => state.byId);

    // Likes keep their dates, so a song downloaded again returns to its place.
    const { rows, mainCount } = useMemo(
        () =>
            withDeletedSection(
                likedTracks.map(like => rowFor(like.trackId, like.trackId, byId, deletedById))
            ),
        [likedTracks, byId, deletedById]
    );

    const addToQueue = useAddToQueueItem(rows);

    /** Moves a song to `to` among the rows shown above "Deleted songs". */
    const moveVisible = useCallback(
        (trackId: string, to: number) =>
            void moveLikedSong(rows.slice(0, mainCount).map(row => row.key), trackId, to),
        [rows, mainCount]
    );

    // Menu equivalents of drag-to-reorder, as in playlists. Available rows
    // already have "Remove from Liked Songs" in the shared menu; unavailable
    // and deleted ones need a way to clear them too.
    const extraMenuItems = useCallback(
        (row: TrackListRow) => {
            if (row.heading !== undefined) return [];

            const remove = {
                label: "Remove from Liked Songs",
                onSelect: () => void setLiked(row.key, false),
            };

            // Deleted songs aren't reordered; they go back where they were.
            if (row.deleted) return [remove];

            const index = rows.findIndex(r => r.key === row.key);
            const move = (to: number) => () => moveVisible(row.key, to);

            return [
                { label: "Move up", onSelect: move(index - 1), disabled: index <= 0 },
                { label: "Move down", onSelect: move(index + 1), disabled: index >= mainCount - 1 },
                ...(row.track ? [] : [remove]),
            ];
        },
        [rows, mainCount, moveVisible]
    );

    const reorder = useCallback(
        (from: number, to: number) => {
            const trackId = from < mainCount ? rows[from]?.key : undefined;

            if (trackId) moveVisible(trackId, to);
        },
        [rows, mainCount, moveVisible]
    );

    return (
        <CollectionView
            kind="Playlist"
            title="Liked Songs"
            cover={<LikedSongsCover size={168} className="collection-header__cover" />}
            rows={rows}
            source={LIKED_SONGS_SOURCE}
            downloadId={LIKED_DOWNLOAD_ID}
            emptyMessage="Songs you like will appear here. Click the heart on any song."
            extraMenuItems={extraMenuItems}
            onReorder={reorder}
            mainCount={mainCount}
            headerMenu={[addToQueue]}
            filterable
        />
    );
}

const noExtraItems = () => [];

/** What was listened to, on any device paired with the server, newest first. */
export function HistoryPage() {
    const plays = useHistoryStore(state => state.plays);
    const status = useHistoryStore(state => state.status);
    const error = useHistoryStore(state => state.error);
    const byId = useLibraryStore(state => state.byId);
    const fromServer = useLibraryStore(state => state.source === "server");
    const deletedById = useDeletedSongsStore(state => state.byId);

    useEffect(() => {
        if (fromServer) void loadHistory();
    }, [fromServer]);

    // A song played twice in a row shows once.
    const { rows, mainCount } = useMemo(() => {
        const listed = plays.filter((play, index) => index === 0 || plays[index - 1].trackId !== play.trackId);
        return withDeletedSection(
            listed.map((play, index) => rowFor(`${index}-${play.playedAt}`, play.trackId, byId, deletedById))
        );
    }, [plays, byId, deletedById]);

    const emptyMessage = !fromServer
        ? "Recently played is kept by the server. Play from the server's library (Settings > Server) to see it."
        : status === "error"
          ? `Couldn't load the history: ${error}`
          : status === "ready"
            ? "Songs you listen to, on any of your devices, appear here."
            : "Loading…";

    return (
        <CollectionView
            kind="History"
            title="Recently played"
            cover={
                <div className="collection-header__cover history-cover" aria-hidden="true">
                    <HistoryIcon />
                </div>
            }
            rows={fromServer ? rows : []}
            source={HISTORY_SOURCE}
            emptyMessage={emptyMessage}
            extraMenuItems={noExtraItems}
            mainCount={fromServer ? mainCount : 0}
        />
    );
}
