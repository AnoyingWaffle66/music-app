import { Track } from "../track/track";

export interface PlaybackProgress {
  trackId: string;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  volume: number;
}

export interface PlaybackController {
  play(path: string): Promise<void>;
  pause(): Promise<void>;
  next(): Promise<Track | null>;
  seek(position: Number): Promise<void>;
  setVolume(volume: Number): Promise<void>;
}