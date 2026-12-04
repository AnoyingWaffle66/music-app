import type { ReactNode } from "react";
import { usePlayback } from "../../playback-context";
import { useLibraryStore } from "../../stores/library-store";
import { useCollectionsStore } from "../../stores/collections-store";
import {
    samePage,
    scrollToSettingsSection,
    useNavigationStore,
    useSettingsNavStore,
    useVisualizerSettingStore,
    type Page,
} from "../../stores/ui-store";
import { SETTINGS_SECTIONS } from "../../pages/settings/settings-sections";
import {
    createPlaylistWithPrompt,
    getLikedSongsMenuItems,
    getNewPlaylistMenuItems,
    getPlaylistMenuItems,
} from "../../playlist-actions";
import { ContextMenu, useMenuAnchor, type ContextMenuItem } from "../context-menu/ContextMenu";
import {
    AlbumIcon,
    ArtistIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    DiscIcon,
    DownloadIcon,
    HeartFilledIcon,
    HistoryIcon,
    LibraryIcon,
    MicrophoneIcon,
    MusicNoteIcon,
    PlusIcon,
    SettingsIcon,
    VisualizerIcon,
} from "../icons/icons";
import { useDownloadStore } from "../../online/download-store";
import { useImportStore } from "../../spotify/import-store";
import "./Sidebar.css";

function HistoryButtons() {
    const canGoBack = useNavigationStore(state => state.back.length > 0);
    const canGoForward = useNavigationStore(state => state.forward.length > 0);
    const goBack = useNavigationStore(state => state.goBack);
    const goForward = useNavigationStore(state => state.goForward);

    return (
        <div className="sidebar__history">
            <button
                className="sidebar__history-button"
                onClick={goBack}
                disabled={!canGoBack}
                title="Back (Alt+←)"
                aria-label="Back"
            >
                <ChevronLeftIcon />
            </button>
            <button
                className="sidebar__history-button"
                onClick={goForward}
                disabled={!canGoForward}
                title="Forward (Alt+→)"
                aria-label="Forward"
            >
                <ChevronRightIcon />
            </button>
        </div>
    );
}

interface NavItemProps {
    page: Page;
    icon?: ReactNode;
    label: string;
    /** Small count shown at the end, e.g. active downloads. */
    badge?: number;
    /** Enables a right-click menu. */
    getContextMenuItems?: () => ContextMenuItem[];
}

function NavItem({ page, icon, label, badge, getContextMenuItems }: NavItemProps) {
    const current = useNavigationStore(state => state.page);
    const navigate = useNavigationStore(state => state.navigate);
    const active = samePage(current, page);
    const menu = useMenuAnchor();

    return (
        <>
            <button
                className={[
                    "sidebar__item",
                    active ? "sidebar__item--active" : "",
                    menu.anchor ? "sidebar__item--menu-open" : "",
                ].join(" ")}
                onClick={() => navigate(page)}
                onContextMenu={getContextMenuItems ? menu.openAtCursor : undefined}
                aria-current={active ? "page" : undefined}
                title={label}
            >
                {icon}
                <span className="sidebar__label">{label}</span>
                {badge !== undefined && badge > 0 && (
                    <span className="sidebar__badge" aria-label={`${badge} active`}>
                        {badge > 99 ? "99+" : badge}
                    </span>
                )}
            </button>

            {menu.anchor && getContextMenuItems && (
                <ContextMenu
                    anchor={menu.anchor}
                    items={getContextMenuItems()}
                    onClose={menu.close}
                />
            )}
        </>
    );
}

/** Downloads running or waiting, plus import songs still to be matched. */
function useActiveDownloadCount(): number {
    const jobs = useDownloadStore(state => state.jobs);
    const items = useImportStore(state => state.items);

    let count = Object.keys(jobs).length;

    for (const item of Object.values(items)) {
        if (item.status === "pending" || item.status === "matching" || item.status === "unmatched" || item.status === "cancelled") {
            count++;
        }
    }

    return count;
}

/** Leaves Settings for the previous page, or Songs if there's nowhere to go back to. */
function exitSettings() {
    const { back, goBack, navigate } = useNavigationStore.getState();

    if (back.length > 0) goBack();
    else navigate({ name: "songs" });
}

/** Slides in over the main sidebar while on Settings, listing the page's sections. */
function SettingsSidebarPanel({ open }: { open: boolean }) {
    const activeSection = useSettingsNavStore(state => state.activeSection);

    return (
        <div
            className={["sidebar__settings", open ? "sidebar__settings--open" : ""].join(" ")}
            inert={!open}
            aria-hidden={!open}
        >
            <button
                className="sidebar__settings-back"
                onClick={exitSettings}
                title="Back"
                aria-label="Back, leave settings"
            >
                <ChevronLeftIcon />
                <span>Settings</span>
            </button>

            <div className="sidebar__section sidebar__section--settings">
                {SETTINGS_SECTIONS.map(({ id, label, icon: Icon }) => {
                    const active = id === activeSection;

                    return (
                        <button
                            key={id}
                            className={["sidebar__item", active ? "sidebar__item--active" : ""].join(" ")}
                            onClick={() => scrollToSettingsSection(id)}
                            aria-current={active ? "true" : undefined}
                            title={label}
                        >
                            <Icon />
                            <span className="sidebar__label">{label}</span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

export function Sidebar() {
    const playlists = useCollectionsStore(state => state.playlists);
    const canCreate = useCollectionsStore(state => state.status === "ready");
    const { playTracks } = usePlayback().actions.library;
    // Right-clicking empty space in the playlists section offers "New playlist".
    const sectionMenu = useMenuAnchor();
    const showVisualizer = useVisualizerSettingStore(state => state.showVisualizerPage);
    const settingsOpen = useNavigationStore(state => state.page.name === "settings");
    const fromServer = useLibraryStore(state => state.source === "server");
    const activeDownloadCount = useActiveDownloadCount();

    return (
        <nav className="sidebar" aria-label="Main">
            <div className="sidebar__main" inert={settingsOpen}>
                <HistoryButtons />

                <div className="sidebar__section">
                    <NavItem page={{ name: "songs" }} icon={<MusicNoteIcon />} label="Songs" />
                    <NavItem page={{ name: "playlists" }} icon={<LibraryIcon />} label="Playlists" />
                    <NavItem page={{ name: "albums" }} icon={<AlbumIcon />} label="Albums" />
                    <NavItem page={{ name: "artists" }} icon={<ArtistIcon />} label="Artists" />
                    <NavItem page={{ name: "album-artists" }} icon={<MicrophoneIcon />} label="Album Artists" />
                    <NavItem page={{ name: "player" }} icon={<DiscIcon />} label="Player" />
                    {fromServer && (
                        <NavItem page={{ name: "history" }} icon={<HistoryIcon />} label="Recently played" />
                    )}
                    {showVisualizer && (
                        <NavItem
                            page={{ name: "visualizer" }}
                            icon={<VisualizerIcon />}
                            label="Visualizer"
                        />
                    )}
                </div>

                <div
                    className="sidebar__section sidebar__section--playlists"
                    onContextMenu={sectionMenu.openAtCursor}
                >
                    <div className="sidebar__heading">
                        <span>Your playlists</span>
                        <button
                            className="sidebar__add"
                            onClick={() => void createPlaylistWithPrompt()}
                            disabled={!canCreate}
                            title="New playlist"
                            aria-label="New playlist"
                        >
                            <PlusIcon />
                        </button>
                    </div>

                    <div className="sidebar__playlists">
                        <NavItem
                            page={{ name: "liked" }}
                            icon={<HeartFilledIcon className="sidebar__liked-icon" />}
                            label="Liked Songs"
                            getContextMenuItems={() => getLikedSongsMenuItems(playTracks)}
                        />

                        {playlists.map(playlist => (
                            <NavItem
                                key={playlist.id}
                                page={{ name: "playlist", playlistId: playlist.id }}
                                label={playlist.name}
                                getContextMenuItems={() =>
                                    getPlaylistMenuItems(playlist, playTracks)
                                }
                            />
                        ))}
                    </div>

                    {sectionMenu.anchor && (
                        <ContextMenu
                            anchor={sectionMenu.anchor}
                            items={getNewPlaylistMenuItems()}
                            onClose={sectionMenu.close}
                        />
                    )}
                </div>

                <div className="sidebar__section sidebar__section--bottom">
                    <NavItem
                        page={{ name: "downloads" }}
                        icon={<DownloadIcon />}
                        label="Downloads"
                        badge={activeDownloadCount}
                    />
                    <NavItem page={{ name: "settings" }} icon={<SettingsIcon />} label="Settings" />
                </div>
            </div>

            <SettingsSidebarPanel open={settingsOpen} />
        </nav>
    );
}
