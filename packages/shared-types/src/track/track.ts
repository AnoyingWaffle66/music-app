export interface Track {
  id: string;
  title: string;
  artistName?: string;
  albumTitle?: string;
  durationMs?: number;
  artworkUrl?: string;
}