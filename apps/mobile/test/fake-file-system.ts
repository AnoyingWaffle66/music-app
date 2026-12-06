/**
 * expo-file-system's `File` and `Directory`, in memory. Paths are uris:
 * directories end with "/". Tests set `fs.download` / `fs.upload` /
 * `fs.pick` to answer the network and picker calls.
 */

interface Entry {
    content: string;
    modified: number;
}

export const fs = {
    files: new Map<string, Entry>(),
    dirs: new Set<string>(),
    clock: 0,
    /** `File.downloadFileAsync`: the file's content for `url`, or throw. */
    download: async (_url: string, _options: unknown): Promise<string> => "data",
    /** `file.upload`. */
    upload: async (_uri: string, _url: string, _options: unknown): Promise<{ status: number; body: string }> => ({ status: 200, body: "{}" }),
    /** `Directory.pickDirectoryAsync`. */
    pick: async (_initial?: string): Promise<{ uri: string }> => {
        throw new Error("cancelled");
    },
    reset() {
        this.files.clear();
        this.dirs = new Set(["file:///document/", "file:///cache/"]);
        this.clock = 0;
        this.download = async () => "data";
        this.upload = async () => ({ status: 200, body: "{}" });
        this.pick = async () => {
            throw new Error("cancelled");
        };
    },
    /** Puts a file in place (and its folders). */
    put(uri: string, content = "data", modified?: number) {
        this.files.set(uri, { content, modified: modified ?? ++this.clock });
        let dir = uri.slice(0, uri.lastIndexOf("/") + 1);
        while (dir.length > "file:///".length) {
            this.dirs.add(dir);
            dir = dir.slice(0, dir.slice(0, -1).lastIndexOf("/") + 1);
        }
    },
};
fs.reset();

type Parent = FakeDirectory | string;

function join(parent: Parent, name?: string): string {
    const base = typeof parent === "string" ? parent : parent.uri;
    if (name === undefined) return base;
    return (base.endsWith("/") ? base : `${base}/`) + name;
}

export class FakeFile {
    readonly uri: string;
    constructor(parent: Parent, name?: string) {
        this.uri = join(parent, name);
    }
    get name(): string {
        return this.uri.slice(this.uri.lastIndexOf("/") + 1);
    }
    get exists(): boolean {
        return fs.files.has(this.uri);
    }
    get size(): number {
        return fs.files.get(this.uri)?.content.length ?? 0;
    }
    get modificationTime(): number | null {
        return fs.files.get(this.uri)?.modified ?? null;
    }
    get parentDirectory(): FakeDirectory {
        return new FakeDirectory(this.uri.slice(0, this.uri.lastIndexOf("/") + 1));
    }
    create() {
        fs.put(this.uri, "");
    }
    delete() {
        if (!fs.files.delete(this.uri)) throw new Error(`No file ${this.uri}`);
    }
    write(content: string) {
        fs.put(this.uri, content);
    }
    textSync(): string {
        const entry = fs.files.get(this.uri);
        if (!entry) throw new Error(`No file ${this.uri}`);
        return entry.content;
    }
    private target(to: FakeFile | FakeDirectory): string {
        return to instanceof FakeDirectory ? join(to, this.name) : to.uri;
    }
    copy(to: FakeFile | FakeDirectory) {
        fs.put(this.target(to), this.textSync());
    }
    moveSync(to: FakeFile | FakeDirectory) {
        const content = this.textSync();
        const target = this.target(to);
        if (fs.files.has(target)) throw new Error(`${target} exists`);
        fs.files.delete(this.uri);
        fs.put(target, content);
    }
    upload(url: string, options: unknown) {
        return fs.upload(this.uri, url, options);
    }
    static async downloadFileAsync(url: string, to: FakeFile, options: { onProgress?: (p: { bytesWritten: number; totalBytes: number }) => void } = {}) {
        const content = await fs.download(url, options);
        options.onProgress?.({ bytesWritten: content.length, totalBytes: content.length });
        fs.put(to.uri, content);
        return to;
    }
}

export class FakeDirectory {
    readonly uri: string;
    constructor(parent: Parent, name?: string) {
        const uri = join(parent, name);
        this.uri = uri.endsWith("/") ? uri : `${uri}/`;
    }
    get name(): string {
        return this.uri.slice(0, -1).slice(this.uri.slice(0, -1).lastIndexOf("/") + 1);
    }
    get exists(): boolean {
        return fs.dirs.has(this.uri);
    }
    create(_options?: unknown) {
        fs.dirs.add(this.uri);
    }
    delete() {
        for (const uri of [...fs.files.keys()]) if (uri.startsWith(this.uri)) fs.files.delete(uri);
        for (const uri of [...fs.dirs]) if (uri.startsWith(this.uri)) fs.dirs.delete(uri);
    }
    list(): (FakeFile | FakeDirectory)[] {
        const direct = (uri: string) => uri.startsWith(this.uri) && uri !== this.uri && !uri.slice(this.uri.length).replace(/\/$/, "").includes("/");
        return [
            ...[...fs.dirs].filter(direct).map(uri => new FakeDirectory(uri)),
            ...[...fs.files.keys()].filter(direct).sort().map(uri => new FakeFile(uri)),
        ];
    }
    static pickDirectoryAsync(initial?: string) {
        return fs.pick(initial);
    }
}

export const expoFileSystemMock = {
    File: FakeFile,
    Directory: FakeDirectory,
    Paths: {
        get document() {
            return new FakeDirectory("file:///document/");
        },
        get cache() {
            return new FakeDirectory("file:///cache/");
        },
    },
};
