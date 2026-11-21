export interface PlaybackProgress {
  trackId: string;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  volume: number;
}

export interface PlaybackController {
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(position: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
}