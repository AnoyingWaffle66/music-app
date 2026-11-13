export interface PlaybackController {
  load(trackId: string): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getPosition(): number;
  getDuration(): number;
}
