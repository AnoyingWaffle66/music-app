/**
 * Who goes first on the link to the server. It can be slow (a home
 * connection's upload), so a song the user is waiting for gets it to
 * itself: covers and songs fetched ahead wait while one is downloading.
 *
 * Work that can wait runs in a {@link Lane}. Work for the song being
 * waited for (its cover, or that song already queued in a lane) isn't
 * held back.
 */

/** Songs being fetched for someone waiting, by track id (a count: the same song can be asked for twice). */
const urgent = new Map<string, number>();
const lanes = new Set<Lane>();

function pumpAll(): void {
    lanes.forEach(lane => lane.pump());
}

/** Runs `task` (fetching `trackId` for someone waiting) with the link to itself. */
export async function whileUrgent<T>(trackId: string, task: () => Promise<T>): Promise<T> {
    urgent.set(trackId, (urgent.get(trackId) ?? 0) + 1);
    // That song may already be queued in a lane: it starts now.
    pumpAll();
    try {
        return await task();
    } finally {
        const count = (urgent.get(trackId) ?? 1) - 1;
        if (count > 0) urgent.set(trackId, count);
        else urgent.delete(trackId);
        pumpAll();
    }
}

interface Job {
    key: string;
    start: () => void;
}

/** A queue of work that waits its turn: `parallel` at once, none while a song is urgent (except that song's). */
export class Lane {
    private queue: Job[] = [];
    private running = 0;

    /** `newestFirst`: after a fast scroll, the rows now on screen load before those scrolled past. */
    constructor(
        private readonly parallel: number,
        private readonly newestFirst = false,
    ) {
        lanes.add(this);
    }

    /** Runs `task` (about track `key`) when it's its turn. */
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            this.queue.push({
                key,
                start: () => {
                    this.running++;
                    task()
                        .then(resolve, reject)
                        .finally(() => {
                            this.running--;
                            this.pump();
                        });
                },
            });
            this.pump();
        });
    }

    pump(): void {
        // Work for an urgent song goes now, even past the limit: whoever waits for it can't wait for others.
        for (let i = this.queue.length - 1; i >= 0; i--) {
            if (urgent.has(this.queue[i].key)) this.queue.splice(i, 1)[0].start();
        }
        if (urgent.size > 0) return;
        while (this.running < this.parallel && this.queue.length > 0) {
            const job = this.newestFirst ? this.queue.pop()! : this.queue.shift()!;
            job.start();
        }
    }
}
