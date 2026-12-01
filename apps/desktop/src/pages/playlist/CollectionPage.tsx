import { useCallback, useMemo, useState } from "react";
import type { PlaybackSource, Track } from "@music/shared-types";
import {
    ContextMenu,
    useMenuAnchor,
    type ContextMenuItem,
} from "../../components/context-menu/ContextMenu";
import { LikedSongsCover, PlaylistCover } from "../../components/playlist-cover/PlaylistCover";
import { MoreIcon, PlayFilledIcon } from "../../components/icons/icons";
import { TrackList, type TrackListRow } from "../../components/track-list/TrackList";
import { formatTotalDuration, pluralize } from "../../format";
import { usePlayback } from "../../playback-context";
import { LIKED_SONGS_SOURCE, playlistSource } from "../../playback-sources";
import {
    movePlaylistEntry,
    removeFromPlaylist,
    renamePlaylist,
    setLiked,
    useCollectionsStore,
    usePlaylist,
} from "../../stores/collections-store";
import { deletePlaylistWithConfirm } from "../../playlist-actions";
import { useLibraryStore } from "../../stores/library-store";
import { getTrackMenuItems } from "../../track-actions";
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

interface CollectionViewProps {
    kind: string;
    title: string;
    cover: React.ReactNode;
    rows: TrackListRow[];
    source: PlaybackSource;
    emptyMessage: string;
    extraMenuItems: (row: TrackListRow) => ContextMenuItem[];
    headerMenu?: { label: string; onSelect: () => void }[];
    /** Makes the title click-to-edit and adds "Rename" to the header menu. */
    onRename?: (name: string) => void;
    onReorder?: (from: number, to: number) => void;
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

function CollectionView({
    kind,
    title,
    cover,
    rows,
    source,
    emptyMessage,
    extraMenuItems,
    headerMenu,
    onRename,
    onReorder,
}: CollectionViewProps) {
    const { actions } = usePlayback();
    const menu = useMenuAnchor();
    const [editingTitle, setEditingTitle] = useState(false);

    const menuItems = [
        ...(onRename ? [{ label: "Rename", onSelect: () => setEditingTitle(true) }] : []),
        ...(headerMenu ?? []),
    ];

    const available = rows.filter(row => row.track !== null);
    const totalSeconds = available.reduce((sum, row) => sum + (row.track?.duration ?? 0), 0);
    const unavailableCount = rows.length - available.length;

    const play = useCallback(
        (index: number) => {
            const { tracks, startIndex } = playableFrom(rows, index);
            actions.library.playTracks(source, tracks, startIndex);
        },
        [actions, rows, source]
    );

    const playFirst = () => play(rows.findIndex(row => row.track !== null));

    const getMenuItems = useCallback(
        (row: TrackListRow) => [
            ...(row.track ? getTrackMenuItems(row.track, actions.library) : []),
            ...extraMenuItems(row),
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
                        {pluralize(rows.length, "song")}
                        {totalSeconds > 0 && ` · ${formatTotalDuration(totalSeconds)}`}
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
                    </div>
                </div>
            </header>

            <TrackList
                rows={rows}
                emptyMessage={emptyMessage}
                onPlay={play}
                getMenuItems={getMenuItems}
                onReorder={onReorder}
            />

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

export function PlaylistPage({ playlistId }: { playlistId: string }) {
    const playlist = usePlaylist(playlistId);
    const byId = useLibraryStore(state => state.byId);

    const rows = useMemo<TrackListRow[]>(
        () =>
            playlist?.entries.map(entry => ({
                key: entry.entryId,
                entryId: entry.entryId,
                track: byId.get(entry.trackId) ?? null,
            })) ?? [],
        [playlist, byId]
    );

    // Menu equivalents of drag-to-reorder, so reordering also works from the
    // keyboard.
    const extraMenuItems = useCallback(
        (row: TrackListRow) => {
            const entryId = row.entryId;

            if (!entryId) return [];

            const index = rows.findIndex(r => r.key === row.key);
            const last = rows.length - 1;
            const move = (to: number) => () =>
                void movePlaylistEntry(playlistId, entryId, to);

            return [
                { label: "Move up", onSelect: move(index - 1), disabled: index <= 0 },
                { label: "Move down", onSelect: move(index + 1), disabled: index >= last },
                {
                    label: "Remove from this playlist",
                    onSelect: () => void removeFromPlaylist(playlistId, entryId),
                },
            ];
        },
        [playlistId, rows]
    );

    const reorder = useCallback(
        (from: number, to: number) => {
            const entryId = rows[from]?.entryId;

            if (entryId) void movePlaylistEntry(playlistId, entryId, to);
        },
        [playlistId, rows]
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
            emptyMessage="This playlist is empty. Add songs from the Songs page."
            extraMenuItems={extraMenuItems}
            onRename={rename}
            onReorder={reorder}
            headerMenu={[
                { label: "Delete", onSelect: () => void deletePlaylistWithConfirm(playlist) },
            ]}
        />
    );
}

export function LikedSongsPage() {
    const likedTracks = useCollectionsStore(state => state.likedTracks);
    const byId = useLibraryStore(state => state.byId);

    const rows = useMemo<TrackListRow[]>(
        () =>
            likedTracks.map(like => ({
                key: like.trackId,
                track: byId.get(like.trackId) ?? null,
            })),
        [likedTracks, byId]
    );

    // Available rows already have "Remove from Liked Songs" in the shared
    // menu; unavailable ones need a way to clear them too.
    const extraMenuItems = useCallback(
        (row: TrackListRow) =>
            row.track
                ? []
                : [
                      {
                          label: "Remove from Liked Songs",
                          onSelect: () => void setLiked(row.key, false),
                      },
                  ],
        []
    );

    return (
        <CollectionView
            kind="Playlist"
            title="Liked Songs"
            cover={<LikedSongsCover size={168} className="collection-header__cover" />}
            rows={rows}
            source={LIKED_SONGS_SOURCE}
            emptyMessage="Songs you like will appear here. Tap the heart on any song."
            extraMenuItems={extraMenuItems}
        />
    );
}
