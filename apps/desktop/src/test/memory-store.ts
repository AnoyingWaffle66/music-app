import { LocalJsonUserLibraryStore, type UserLibraryFile } from "@music/sync";

/** A real local library store over an in-memory file. */
export function memoryUserLibraryStore(initial?: object) {
    const file = {
        contents: initial ? JSON.stringify({ version: 1, userId: "local", playlists: [], likedTracks: [], ...initial }) : null,
        async read() {
            return file.contents;
        },
        async write(_: string, contents: string) {
            file.contents = contents;
        },
    } satisfies UserLibraryFile & { contents: string | null };
    return { store: new LocalJsonUserLibraryStore("local", file), file };
}
