/**
 * Shared SVG icons. Icons only define geometry; fill/stroke comes from the
 * surrounding CSS (e.g. `.icon-button svg`, `.queue__action svg`).
 *
 * There are two play/pause styles: the outline glyphs suit stroked contexts
 * (queue rows), the filled glyphs suit filled contexts (main play button).
 */

interface IconProps {
    className?: string;
}

/* ---------- Playback ---------- */

export const PlayIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M7 5l12 7-12 7z" />
    </svg>
);

export const PauseIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M8 5v14" />
        <path d="M16 5v14" />
    </svg>
);

export const PlayFilledIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M7 4.5v15l12-7.5z" />
    </svg>
);

export const PauseFilledIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M8 5h3v14H8zM15 5h3v14h-3z" />
    </svg>
);

export const PreviousIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M6 5v14" />
        <path d="M19 5L8 12l11 7z" />
    </svg>
);

export const NextIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M18 5v14" />
        <path d="M5 5l11 7-11 7z" />
    </svg>
);

export const RepeatIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M17 2l4 4-4 4" />
        <path d="M3 11V9a3 3 0 0 1 3-3h15" />
        <path d="M7 22l-4-4 4-4" />
        <path d="M21 13v2a3 3 0 0 1-3 3H3" />
    </svg>
);

/** The repeat arrows with a "1" between them: repeat this song. */
export const RepeatOneIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M17 2l4 4-4 4" />
        <path d="M3 11V9a3 3 0 0 1 3-3h15" />
        <path d="M7 22l-4-4 4-4" />
        <path d="M21 13v2a3 3 0 0 1-3 3H3" />
        <path d="M11 10.5l1.5-1v5" />
    </svg>
);

export const ShuffleIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M17 3l4 4-4 4" />
        <path d="M3 17h3.5a4 4 0 0 0 3.3-1.7l4.4-6.6A4 4 0 0 1 17.5 7H21" />
        <path d="M17 13l4 4-4 4" />
        <path d="M3 7h3.5a4 4 0 0 1 3.3 1.7l.7 1" />
        <path d="M13.5 14.3l.7 1A4 4 0 0 0 17.5 17H21" />
    </svg>
);

export const VolumeIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M11 5L6 9H3v6h3l5 4z" />
        <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    </svg>
);

/* ---------- Library / queue ---------- */

export const FolderIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
);

export const QueueIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M3 8h18" />
        <path d="M3 12h18" />
        <path d="M3 16h18" />
    </svg>
);

export const AddToQueueIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M3 6h13" />
        <path d="M3 11h13" />
        <path d="M3 16h7" />
        <path d="M18 13v8" />
        <path d="M14 17h8" />
    </svg>
);

export const MoreIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <circle cx="5" cy="12" r="1.6" />
        <circle cx="12" cy="12" r="1.6" />
        <circle cx="19" cy="12" r="1.6" />
    </svg>
);

/* ---------- Collections ---------- */

const HEART_PATH =
    "M12 20.5s-7.5-4.6-9.2-9.4C1.6 7.6 3.9 4.5 7.2 4.5c2 0 3.6 1.1 4.8 2.8 1.2-1.7 2.8-2.8 4.8-2.8 3.3 0 5.6 3.1 4.4 6.6-1.7 4.8-9.2 9.4-9.2 9.4z";

export const HeartIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d={HEART_PATH} />
    </svg>
);

/** Same geometry as HeartIcon; the surrounding CSS fills it. */
export const HeartFilledIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d={HEART_PATH} />
    </svg>
);

export const PlusIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M12 5v14" />
        <path d="M5 12h14" />
    </svg>
);

export const DownloadIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M12 4v11" />
        <path d="M7 10.5l5 5 5-5" />
        <path d="M5 19.5h14" />
    </svg>
);

export const CloseIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M6 6l12 12" />
        <path d="M18 6L6 18" />
    </svg>
);

export const SearchIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <circle cx="11" cy="11" r="6.5" />
        <path d="M16 16l4.5 4.5" />
    </svg>
);

/* ---------- Navigation ---------- */

export const ChevronLeftIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M15 5l-7 7 7 7" />
    </svg>
);

export const ChevronRightIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M9 5l7 7-7 7" />
    </svg>
);

export const MusicNoteIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M9 18V5l11-2v13" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="17" cy="16" r="3" />
    </svg>
);

export const LibraryIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M4 4v16" />
        <path d="M9 4v16" />
        <path d="M14 4.5l5.5 15" />
    </svg>
);

/** A record sleeve: albums. */
export const AlbumIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <circle cx="12" cy="12" r="4.5" />
        <circle cx="12" cy="12" r="0.8" />
    </svg>
);

/** A person: artists. */
export const ArtistIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
    </svg>
);

export const SettingsIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
);

export const HistoryIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M3 12a9 9 0 1 0 3-6.7" />
        <path d="M3 4v5h5" />
        <path d="M12 7v5l3 2" />
    </svg>
);

export const DevicesIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <rect x="2" y="4" width="14" height="10" rx="1.5" />
        <path d="M6 18h6" />
        <rect x="17" y="8" width="5" height="12" rx="1" />
    </svg>
);

export const ServerIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <rect x="3" y="4" width="18" height="7" rx="1.5" />
        <rect x="3" y="13" width="18" height="7" rx="1.5" />
        <path d="M7 7.5h.01" />
        <path d="M7 16.5h.01" />
    </svg>
);

export const DiscIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <circle cx="12" cy="12" r="9" />
        <circle cx="12" cy="12" r="2.5" />
    </svg>
);

/** The Lyrics page: a microphone. */
export const LyricsIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <rect x="9" y="3" width="6" height="11" rx="3" />
        <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
        <path d="M12 17.5V21" />
    </svg>
);

/* ---------- Visualizer ---------- */

/** The Visualizer page (sidebar) and the "Spectrum bars" style. */
export const VisualizerIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M4 20v-6M9 20V8M14 20v-9M19 20V4" />
    </svg>
);

/** Three faders: the equalizer. */
export const EqualizerIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M6 4v6M6 14v6M12 4v2M12 10v10M18 4v10M18 18v2M4 12h4M10 8h4M16 16h4" />
    </svg>
);

export const VisualizerMirroredIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M4 10v4M9 5v14M14 8v8M19 3v18" />
    </svg>
);

export const VisualizerWaveIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path d="M2 12c2 0 2-6 4-6s2 12 4 12 2-9 4-9 2 6 4 6 2-3 4-3" />
    </svg>
);

export const VisualizerRadialIcon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l2.5 2.5M16.5 16.5L19 19M19 5l-2.5 2.5M7.5 16.5L5 19" />
    </svg>
);
