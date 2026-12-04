import type { Track } from "./track/track";

export const scanPhases = ["discoveringFiles", "readingTags", "updatingIndex", "updatingArtwork"] as const;

export interface ScanProgress {
    phase: typeof scanPhases[number];
    position: number;
    total: number | null;
}

export const scanLabels: Record<ScanProgress["phase"], string> = {
    discoveringFiles: "Finding music files",
    readingTags: "Reading track metadata",
    updatingIndex: "Updating the library index",
    updatingArtwork: "Updating artwork",
};

export const initialScanProgress: ScanProgress = { phase: "discoveringFiles", position: 0, total: null };

export function scanProgressDisplay({ phase, position, total }: ScanProgress) {
    const step = scanPhases.indexOf(phase) + 1;
    const phasePercent = total === null ? null : total === 0 ? 100 : Math.min(100, Math.round(100 * position / total));
    return {
        label: scanLabels[phase],
        overall: Math.round((100 * (step - 1) + (phasePercent ?? 0)) / scanPhases.length),
        phase: phasePercent,
        count: total === null ? position.toLocaleString() : `${position.toLocaleString()} of ${total.toLocaleString()}`,
    };
}

export interface AlbumEntry {
    key: string;
    name: string;
    artist: string;
    artistKey?: string | null;
    year?: number | null;
    duration?: number | null;
    albumArt?: string | null;
    trackIds: string[];
}

export interface ArtistEntry {
    key: string;
    name: string;
    artwork?: string | null;
    trackIds: string[];
    albumKeys: string[];
}

export interface YearEntry {
    year: number;
    trackIds: string[];
}

export interface LibraryData {
    tracks: Track[];
    albums: AlbumEntry[];
    artists: ArtistEntry[];
    /** Absent in older server responses and saved catalogs. */
    albumArtists?: ArtistEntry[];
    years: YearEntry[];
}
