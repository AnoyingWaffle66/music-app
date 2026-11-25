
import {
    type PlaybackController,
    PlaybackProgress,
    type Track
} from "@music/shared-types";
import { PlaybackQueue } from "@music/queue";
import { invoke } from "@tauri-apps/api/core";
import { PlaybackState } from "./enums/PlaybackState";

export interface PlaybackSnapshot {
    state: PlaybackState;
    position: number;
    duration: number;
    volume: number;
    status: string;
    looping: boolean;
}

export class PlaybackControllerDesktop implements PlaybackController {
    queue = new PlaybackQueue();
    playbackProgress = new PlaybackProgress();

    private snapshot: PlaybackSnapshot = {
        state: PlaybackState.STOPPED,
        position: 0,
        duration: 0,
        volume: 0.05,
        status: "Fine",
        looping: true
    };

    private listeners = new Set<() => void>();

    private progressInterval: ReturnType<typeof setInterval> | null = null;
    private requestInProgress = false;
    private changingPosition = false;

    subscribe = (listener: () => void) => {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    };

    getSnapshot = (): PlaybackSnapshot => {
        return this.snapshot;
    };

    private updateSnapshot(update: Partial<PlaybackSnapshot>) {
        this.snapshot = {
            ...this.snapshot,
            ...update
        };

        this.listeners.forEach(listener => listener());
    }

    private setError(error: unknown) {
        const message = String(error);

        console.error(message);
        this.updateSnapshot({
            status: `Error: ${message}`
        });
    }

    setQueue(tracks: Track[]) {
        this.stopProgressPolling();
        this.queue.setQueue(tracks);

        this.playbackProgress = new PlaybackProgress();

        this.updateSnapshot({
            state: PlaybackState.STOPPED,
            position: 0,
            duration: 0,
            status: "Fine"
        });
    }

    async play(): Promise<void> {
        const track = this.queue.getCurrentTrack();

        if (!track) {
            this.updateSnapshot({
                status: "No track selected"
            });
            return;
        }

        try {
            await invoke("play_file", {
                path: track.uri
            });

            this.playbackProgress.isPlaying = true;

            const duration = await invoke<number>("get_duration");

            this.playbackProgress.setDuration(duration);

            this.updateSnapshot({
                state: PlaybackState.PLAYING,
                position: 0,
                duration,
                status: "Fine"
            });

            this.startProgressPolling();
        } catch (error) {
            this.setError(error);
        }
    }

    async pause(): Promise<void> {
        try {
            await invoke("pause_file");

            this.playbackProgress.isPlaying = false;
            this.stopProgressPolling();

            this.updateSnapshot({
                state: PlaybackState.PAUSED
            });
        } catch (error) {
            this.setError(error);
        }
    }

    async resume(): Promise<void> {
        try {
            await invoke("resume_file");

            this.playbackProgress.isPlaying = true;

            this.updateSnapshot({
                state: PlaybackState.PLAYING
            });

            this.startProgressPolling();
        } catch (error) {
            this.setError(error);
        }
    }

    async next(): Promise<Track | null> {
        const track = this.queue.next();

        if (!track) {
            this.stopProgressPolling();
            this.playbackProgress.isPlaying = false;

            this.updateSnapshot({
                state: PlaybackState.STOPPED
            });

            return null;
        }

        await this.play();
        return track;
    }

    async previous(): Promise<Track | null> {
        const track = this.queue.previous();

        if (!track) return null;

        await this.play();
        return track;
    }

    async seek(position: number): Promise<void> {
        this.changingPosition = true;

        try {
            await invoke("seek_file", {
                location: position
            });

            this.playbackProgress.setPosition(position);

            this.updateSnapshot({
                position
            });
        } catch (error) {
            this.setError(error);
        } finally {
            this.changingPosition = false;
        }
    }

    async setVolume(volume: number): Promise<void> {
        try {
            await invoke("set_volume", {
                volume
            });

            this.updateSnapshot({
                volume
            });
        } catch (error) {
            this.setError(error);
        }
    }

    private startProgressPolling() {
        this.stopProgressPolling();

        this.progressInterval = setInterval(() => {
            void this.updateProgress();
        }, 100);
    }

    private stopProgressPolling() {
        if (this.progressInterval !== null) {
            clearInterval(this.progressInterval);
            this.progressInterval = null;
        }
    }

    private async updateProgress() {
        if (this.requestInProgress || this.changingPosition) return;

        this.requestInProgress = true;

        try {
            const position = await invoke<number>("get_position");

            if (this.changingPosition) return;

            const finished = await invoke<boolean>("is_end");

            if (finished) {
                await this.next();
                return;
            }

            this.playbackProgress.setPosition(position);

            this.updateSnapshot({
                position
            });
        } catch (error) {
            this.setError(error);
        } finally {
            this.requestInProgress = false;
        }
    }

    previewPosition(position: number) {
        this.changingPosition = true;

        this.updateSnapshot({
            position
        });
    }

    setLooping(looping: boolean): void {
        this.queue.setLooping(looping);

        this.updateSnapshot({
            looping
        });
    }

    async selectTrack(index: number, autoPlay = true): Promise<void> {
        const track = this.queue.select(index);

        if (!track) return;

        if (autoPlay) {
            await this.play();
        } else {
            try {
                await invoke("load_file", {
                    path: track.uri,
                });

                const duration = await invoke<number>(
                    "get_duration"
                );

                this.playbackProgress.isPlaying = false;
                this.playbackProgress.setDuration(duration);

                this.updateSnapshot({
                    state: PlaybackState.PAUSED,
                    position: 0,
                    duration,
                    status: "Fine",
                });
            } catch (error) {
                this.setError(error);
            }
        }
    }
}
