import { DevicesIcon, DiscIcon, DownloadIcon, EqualizerIcon, FolderIcon, ServerIcon, VisualizerIcon } from "../../components/icons/icons";

/** The Settings page's sections, in page order, as listed in the settings sidebar. */
export const SETTINGS_SECTIONS = [
    { id: "music-folder", label: "Music folder", icon: FolderIcon },
    { id: "server", label: "Server", icon: ServerIcon },
    { id: "devices", label: "Sync devices", icon: DevicesIcon },
    { id: "player", label: "Player", icon: DiscIcon },
    { id: "visualizer", label: "Visualizer", icon: VisualizerIcon },
    { id: "equalizer", label: "Equalizer", icon: EqualizerIcon },
    { id: "spotify", label: "Import from Spotify", icon: DownloadIcon },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

/** The DOM id of a section's card, used to scroll to it. */
export function settingsSectionDomId(id: SettingsSectionId): string {
    return `settings-section-${id}`;
}
