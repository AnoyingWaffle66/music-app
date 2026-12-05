import { requireNativeModule, type EventSubscription } from "expo-modules-core";

/**
 * The phone's SSH connection to the user's server (android/…/SshSession.kt).
 * One connection at a time; the tunnel it opens is what the rest of the app
 * uses as the server's address.
 */

export type SignIn = "deviceKey" | "none" | "password" | "keyboardInteractive";

export type ConnectResult =
    | { ok: true; hostKey: string; signIn: SignIn }
    | {
          ok: false;
          /** confirmHostKey: a server not seen before; nothing was sent to it. */
          kind: "unreachable" | "hostKeyChanged" | "confirmHostKey" | "authFailed" | "other";
          message: string;
          /** Sign-in methods the server offered (authFailed). */
          methods: string[];
          /** confirmHostKey: its fingerprint, to check and then pass as `expectedHostKey`. */
          fingerprint?: string | null;
      };

export interface ConnectOptions {
    host: string;
    port: number;
    user: string;
    password?: string | null;
    /** This device's key (from {@link generateDeviceKey}). */
    deviceKey?: string | null;
    /** The server's identity, remembered from the first connection. */
    expectedHostKey?: string | null;
}

export interface ExecResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

interface MusicSshNative {
    generateDeviceKey(comment: string): {
        deviceKey: string;
        authorizedKey: string;
    };
    authorizedKey(deviceKey: string, comment: string): string;
    connect(options: ConnectOptions): Promise<ConnectResult>;
    exec(command: string, stdin: string | null): Promise<ExecResult>;
    openTunnel(remotePort: number): Promise<number>;
    downloadSong(url: string, headers: Record<string, string>, partPath: string, targetPath: string): Promise<SongDownload>;
    songDownloaded(handle: string): Promise<void>;
    isConnected(): boolean;
    disconnect(): Promise<void>;
    addListener(event: "onDisconnected", listener: (event: { message: string }) => void): EventSubscription;
}

const native = requireNativeModule<MusicSshNative>("MusicSsh");

/** A new Ed25519 key for this device, and its `authorized_keys` line. */
export function generateDeviceKey(comment: string): {
    deviceKey: string;
    authorizedKey: string;
} {
    return native.generateDeviceKey(comment);
}

export function authorizedKey(deviceKey: string, comment: string): string {
    return native.authorizedKey(deviceKey, comment);
}

/** Connects and signs in. Expected failures resolve with `ok: false`. */
export function connect(options: ConnectOptions): Promise<ConnectResult> {
    return native.connect({
        password: null,
        deviceKey: null,
        expectedHostKey: null,
        ...options,
    });
}

/** Runs a shell command on the server; `stdin` is written to it. */
export function exec(command: string, stdin: string | null = null): Promise<ExecResult> {
    return native.exec(command, stdin);
}

/** Forwards a local port to the server's 127.0.0.1:`remotePort`; resolves with the local port. */
export function openTunnel(remotePort: number): Promise<number> {
    return native.openTunnel(remotePort);
}

export interface SongDownload {
    handle: string;
    /** Where the player can play the song from while it downloads; null if only once downloaded. */
    streamUrl: string | null;
}

/**
 * Starts downloading a song to `partPath`, moved to `targetPath` when
 * complete (android/…/SongStreams.kt). Resolves once the server answers
 * (rejects if it refuses); {@link songDownloaded} waits for the end.
 */
export function downloadSong(
    url: string,
    headers: Record<string, string>,
    partPath: string,
    targetPath: string,
): Promise<SongDownload> {
    return native.downloadSong(url, headers, partPath, targetPath);
}

/** Resolves when the download is complete and in place; rejects if it failed. */
export function songDownloaded(handle: string): Promise<void> {
    return native.songDownloaded(handle);
}

export function isConnected(): boolean {
    return native.isConnected();
}

export function disconnect(): Promise<void> {
    return native.disconnect();
}

export function onDisconnected(listener: (message: string) => void): EventSubscription {
    return native.addListener("onDisconnected", event => listener(event.message));
}
