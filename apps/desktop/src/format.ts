/** Formats seconds as m:ss (or h:mm:ss for an hour or more). */
export function formatDuration(totalSeconds: number): string {
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) totalSeconds = 0;

    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    const ss = seconds.toString().padStart(2, "0");

    return hours > 0
        ? `${hours}:${minutes.toString().padStart(2, "0")}:${ss}`
        : `${minutes}:${ss}`;
}

/** Describes a total length like "1 hr 12 min" or "34 min". */
export function formatTotalDuration(totalSeconds: number): string {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.round((totalSeconds % 3600) / 60);

    if (hours > 0) return `${hours} hr ${minutes} min`;
    return `${minutes} min`;
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
    return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}
