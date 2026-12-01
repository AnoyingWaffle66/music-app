import { Track } from "./track";

export interface TrackSource {
    id: string;

    select(): Promise<void>;

    getTracks(): Promise<Track[]>;

    getTrackUri(track: Track): Promise<string>;
}