export interface Track {
    id: string;
    title: string;
    artist?: string;
    album?: string;
    duration?: number;

    // Identifies where the track is located.
    sourceId: string;

    // Opaque location understood by the source.
    uri: string;
}