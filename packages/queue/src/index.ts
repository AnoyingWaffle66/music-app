import type { Track } from "@music/shared-types";

export class PlaybackQueue {
    private tracks: Track[] = [];
    private currentIndex: number = -1;
    private looping: boolean = false;

    setQueue(tracks: Track[]) {
        this.tracks = tracks;
        this.currentIndex = tracks.length > 0 ? 0 : 1;
    }

    getTracks(): Track[] {
        return this.tracks;
    }

    getCurrentTrack(): Track | null {
        if (this.currentIndex < 0) return null;

        return this.tracks[this.currentIndex] ?? null;
    }

    next(): Track | null {
        if (this.tracks.length === 0) return null;

        if (this.currentIndex < this.tracks.length - 1) {
            this.currentIndex++;
        } else if (this.looping) {
            this.currentIndex = 0;
        } else {
            return null;
        }

        return this.getCurrentTrack();
    }

    previous(): Track | null {
        if (this.tracks.length === 0) return null;

        if (this.currentIndex > 0) {
            this.currentIndex--;
        } else if (this.looping) {
            this.currentIndex = this.tracks.length - 1;
        } else {
            return null;
        }

        return this.getCurrentTrack();
    }

    setLoopgin(looping: boolean) {
        this.looping = looping;
    }

    isLooping(): boolean {
        return this.looping;
    }
}