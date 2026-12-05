import { requireNativeModule, type EventSubscription } from "expo-modules-core";

/**
 * The phone's own music (android/…/MusicCoreModule.kt): music-core from
 * crates/music-mobile for the library, covers, online search, downloads and
 * Spotify, and the Android pieces around them.
 */

export interface PermissionResponse {
    granted: boolean;
    canAskAgain: boolean;
    status: "granted" | "denied" | "undetermined";
}

interface MusicCoreNative {
    start(): Promise<string>;
    call(method: string, args: string): Promise<string>;
    updateYtDlp(): Promise<string | null>;
    defaultMusicFolder(): string;
    getAudioPermission(): Promise<PermissionResponse>;
    requestAudioPermission(): Promise<PermissionResponse>;
    canWriteFolder(path: string): Promise<boolean>;
    hasAllFilesAccess(): boolean;
    requestAllFilesAccess(): Promise<boolean>;
    scanFiles(paths: string[]): Promise<(string | null)[]>;
    trash(paths: string[]): Promise<string[] | null>;
    untrash(uris: string[]): Promise<boolean>;
    setPeerDiscovery(on: boolean): void;
    addListener(event: "onDownload" | "onRedownload", listener: (event: { json: string }) => void): EventSubscription;
    addListener(event: "onPeer", listener: (event: { name: string; json: string }) => void): EventSubscription;
}

const native = requireNativeModule<MusicCoreNative>("MusicCore");

/** A failed music-core call; `error` is what Rust sent (often `{kind, message}`). */
export class CoreError extends Error {
    constructor(
        readonly method: string,
        readonly error: unknown,
    ) {
        super(describe(error));
        this.name = "CoreError";
    }

    /** The `kind` of an online or Spotify error, e.g. "network". */
    get kind(): string | undefined {
        return typeof this.error === "object" && this.error !== null && "kind" in this.error
            ? String((this.error as { kind: unknown }).kind)
            : undefined;
    }
}

function describe(error: unknown): string {
    if (typeof error === "string") return error;
    if (typeof error === "object" && error !== null) {
        const { message, kind } = error as { message?: unknown; kind?: unknown };
        if (typeof message === "string") return message;
        if (typeof kind === "string") return kind;
    }
    return "Something went wrong";
}

function unwrap<T>(method: string, answer: string): T {
    const parsed = JSON.parse(answer) as { ok?: T; err?: unknown };
    if ("err" in parsed) throw new CoreError(method, parsed.err);
    return parsed.ok as T;
}

let started: Promise<void> | null = null;

/** Starts music-core once; later calls share the first start. */
export function start(): Promise<void> {
    started ??= native.start().then(answer => unwrap<null>("start", answer)).then(() => undefined);
    started.catch(() => {
        started = null;
    });
    return started;
}

/** Calls music-core (crates/music-mobile's `dispatch`). */
export async function call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    await start();
    return unwrap<T>(method, await native.call(method, JSON.stringify(args)));
}

export function updateYtDlp(): Promise<string | null> {
    return native.updateYtDlp();
}

export function defaultMusicFolder(): string {
    return native.defaultMusicFolder();
}

export function getAudioPermission(): Promise<PermissionResponse> {
    return native.getAudioPermission();
}

export function requestAudioPermission(): Promise<PermissionResponse> {
    return native.requestAudioPermission();
}

/** Whether songs can be saved into a folder by path (see MusicCoreModule.kt). */
export function canWriteFolder(path: string): Promise<boolean> {
    return native.canWriteFolder(path);
}

/** Android's "All files access" (always true before Android 11). */
export function hasAllFilesAccess(): boolean {
    return native.hasAllFilesAccess();
}

/** Opens Android's "All files access" screen; whether it's on afterwards. */
export function requestAllFilesAccess(): Promise<boolean> {
    return native.requestAllFilesAccess();
}

export function scanFiles(paths: string[]): Promise<(string | null)[]> {
    return native.scanFiles(paths);
}

/** Android's trash, after its own dialog: media uris, or null if refused. */
export function trash(paths: string[]): Promise<string[] | null> {
    return native.trash(paths);
}

export function untrash(uris: string[]): Promise<boolean> {
    return native.untrash(uris);
}

export function onDownload<T>(listener: (update: T) => void): EventSubscription {
    return native.addListener("onDownload", event => listener(JSON.parse(event.json) as T));
}

export function onRedownload<T>(listener: (update: T) => void): EventSubscription {
    return native.addListener("onRedownload", event => listener(JSON.parse(event.json) as T));
}

/** Peer sync's events: `peer:status`, `peer:changed`, `peer:removed`, `peer:paired`, `peer:moved`, `peer:files`. */
export function onPeer(listener: (name: string, payload: unknown) => void): EventSubscription {
    return native.addListener("onPeer", event => listener(event.name, JSON.parse(event.json) as unknown));
}

/** Lets mDNS through while peer sync looks for devices (see MusicCoreModule.kt). */
export function setPeerDiscovery(on: boolean): void {
    native.setPeerDiscovery(on);
}
