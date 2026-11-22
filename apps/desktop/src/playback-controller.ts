import { PlaybackController, Track } from "@music/shared-types";
import { PlaybackQueue } from "@music/queue";
import { invoke } from "@tauri-apps/api/core";

export class PlaybackControllerDesktop implements PlaybackController {
    queue = new PlaybackQueue();

    async play(path: string): Promise<void> {

    }
    async pause(): Promise<void> {

    }
    async next(): Promise<Track | null> {
        return this.queue.next() ?? null;
    }
    async seek(position: Number): Promise<void>{
        try {
            await invoke("seek_file", {
                location: position
            });
        } catch (error) {
            console.error(String(error));
        }
    }
    async setVolume(volume: number): Promise<void> {

    }
}