export interface Track {
    id: string;
    title: string;
    artist?: string;
    album?: string;
    albumKey?: string;
    artistKeys?: string[];
    genre?: string;
    year?: number;
    trackNumber?: number;
    discNumber?: number;
    duration?: number;
    /** From the file's tags; used to recognize songs already in the library. */
    isrc?: string;
    musicbrainzRecordingId?: string;
    coverArt?: string;
    /** Scanner artwork shared by the album’s tracks. */
    albumArt?: string;

    // Identifies where the track is located.
    sourceId: string;

    // Opaque location understood by the source.
    uri: string;
}
