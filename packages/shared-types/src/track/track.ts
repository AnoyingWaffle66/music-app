export interface Track {
    id: string;
    title: string;
    artist?: string;
    album?: string;
    genre?: string;
    year?: number;
    trackNumber?: number;
    discNumber?: number;
    duration?: number;
    coverArt?: string;

    // Identifies where the track is located.
    sourceId: string;

    // Opaque location understood by the source.
    uri: string;
}