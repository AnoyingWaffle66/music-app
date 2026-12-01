import type { Track } from "../track/track";
import { PlaybackQueue } from "../../../queue";

export class PlaybackProgress {
    trackId: string;
    positionSeconds: number;
    durationSeconds: number;
    isPlaying: boolean;

    constructor() {
        this.trackId = "";
        this.positionSeconds = 0;
        this.durationSeconds = 0;
        this.isPlaying = false;
    }

    setPosition(positionSeconds: number) {
        this.positionSeconds = Math.min(
            positionSeconds,
            this.durationSeconds
        );
    }

    getPosition(): number {
        return this.positionSeconds;
    }

    setDuration(durationSeconds: number) {
        this.durationSeconds = durationSeconds;
    }

    getDuration(): number {
        return this.durationSeconds;
    }
}

export interface PlaybackController {
    queue: PlaybackQueue;
    playbackProgress: PlaybackProgress;

    play(): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    next(): Promise<Track | null>;
    previous(): Promise<Track | null>;
    seek(position: number): Promise<void>;
    setVolume(volume: number): Promise<void>;
}