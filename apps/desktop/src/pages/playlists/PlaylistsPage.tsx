import type { ReactNode } from "react";
import type { Playlist } from "@music/shared-types";
import {
    ContextMenu,
    useMenuAnchor,
    type ContextMenuItem,
} from "../../components/context-menu/ContextMenu";
import { LikedSongsCover, PlaylistCover } from "../../components/playlist-cover/PlaylistCover";
import { MoreIcon, PlayFilledIcon, PlusIcon } from "../../components/icons/icons";
import { pluralize } from "../../format";
import { usePlayback } from "../../playback-context";
import { useCollectionsStore } from "../../stores/collections-store";
import { navigate, type Page } from "../../stores/ui-store";
import {
    createPlaylistWithPrompt,
    getLikedSongsMenuItems,
    getNewPlaylistMenuItems,
    getPlaylistMenuItems,
    playLikedSongs,
    playPlaylist,
} from "../../playlist-actions";
import "../pages.css";

export function PlaylistsPage() {
    const { actions } = usePlayback();
    const playlists = useCollectionsStore(state => state.playlists);
    const likedTracks = useCollectionsStore(state => state.likedTracks);
    const status = useCollectionsStore(state => state.status);
    const error = useCollectionsStore(state => state.error);

    const { playTracks } = actions.library;
    // Right-clicking anywhere a card doesn't cover offers "New playlist".
    const pageMenu = useMenuAnchor();

    return (
        <div className="page page--scroll" onContextMenu={pageMenu.openAtCursor}>
            <header className="page__header">
                <div>
                    <h1 className="page__title">Playlists</h1>
                    <p className="page__subtitle">{pluralize(playlists.length, "playlist")}</p>
                </div>

                <div className="page__header-actions">
                    <button
                        className="button button--primary page__icon-button"
                        onClick={() => void createPlaylistWithPrompt()}
                        disabled={status !== "ready"}
                    >
                        <PlusIcon />
                        New playlist
                    </button>
                </div>
            </header>

            {status === "error" && (
                <p className="page__error">
                    Couldn't load your playlists, so changes are disabled to protect the
                    saved file. {error}
                </p>
            )}

            <div className="playlist-grid">
                <PlaylistCard
                    title="Liked Songs"
                    subtitle={pluralize(likedTracks.length, "song")}
                    cover={<LikedSongsCover size={160} />}
                    page={{ name: "liked" }}
                    showMore
                    onPlay={
                        likedTracks.length > 0 ? () => playLikedSongs(playTracks) : undefined
                    }
                    getContextMenuItems={() => getLikedSongsMenuItems(playTracks)}
                />

                {playlists.map(playlist => (
                    <PlaylistCard
                        key={playlist.id}
                        title={playlist.name}
                        subtitle={pluralize(playlist.entries.length, "song")}
                        cover={<PlaylistCover playlist={playlist} size={160} />}
                        page={{ name: "playlist", playlistId: playlist.id }}
                        playlist={playlist}
                        onPlay={
                            playlist.entries.length > 0
                                ? () => playPlaylist(playTracks, playlist)
                                : undefined
                        }
                        getContextMenuItems={() => getPlaylistMenuItems(playlist, playTracks)}
                    />
                ))}
            </div>

            {pageMenu.anchor && (
                <ContextMenu
                    anchor={pageMenu.anchor}
                    items={getNewPlaylistMenuItems()}
                    onClose={pageMenu.close}
                />
            )}
        </div>
    );
}

interface PlaylistCardProps {
    title: string;
    subtitle: string;
    cover: ReactNode;
    page: Page;
    /** Set for user playlists, enabling the "More options" button. */
    playlist?: Playlist;
    /** Shows the "More options" button without a playlist (albums, artists). */
    showMore?: boolean;
    /** Round cover (artists). */
    round?: boolean;
    onPlay?: () => void;
    /** Shared by the right-click menu and the "More options" button. */
    getContextMenuItems: () => ContextMenuItem[];
}

export function PlaylistCard({
    title,
    subtitle,
    cover,
    page,
    playlist,
    showMore,
    round,
    onPlay,
    getContextMenuItems,
}: PlaylistCardProps) {
    const menu = useMenuAnchor();

    return (
        <div
            className={`playlist-card ${menu.anchor ? "playlist-card--menu-open" : ""}`}
            onContextMenu={menu.openAtCursor}
        >
            {/* Covers the whole card so any click opens it; the play and
                menu buttons sit above it. */}
            <button
                className="playlist-card__open"
                onClick={() => navigate(page)}
                aria-label={`Open ${title}`}
            />

            <div className={`playlist-card__cover ${round ? "playlist-card__cover--round" : ""}`}>
                {cover}

                {onPlay && (
                    <button
                        className="play-button playlist-card__play"
                        onClick={onPlay}
                        title={`Play ${title}`}
                        aria-label={`Play ${title}`}
                    >
                        <PlayFilledIcon />
                    </button>
                )}
            </div>

            <span className="playlist-card__title">{title}</span>
            <span className="playlist-card__subtitle">{subtitle}</span>

            {(playlist || showMore) && (
                <button
                    className="track-list__more-button playlist-card__more"
                    onClick={event => menu.toggleFrom(event.currentTarget)}
                    title="More options"
                    aria-label={`More options for ${title}`}
                    aria-haspopup="menu"
                    aria-expanded={menu.anchor !== null}
                >
                    <MoreIcon />
                </button>
            )}

            {menu.anchor && (
                <ContextMenu
                    anchor={menu.anchor}
                    items={getContextMenuItems()}
                    onClose={menu.close}
                />
            )}
        </div>
    );
}
