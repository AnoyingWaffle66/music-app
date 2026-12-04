import { create } from "zustand";
import { getDocumentAsync, type DocumentPickerAsset } from "expo-document-picker";
import { File } from "expo-file-system";
import * as Core from "../../modules/music-core";
import { ensureFolderPermission, ensureFolderWritable, fileUri, chooseDefaultMusicFolder } from "../library/folder";
import { refreshLibrary } from "../library/library-store";
import { connectServer, describeServerError, serverClient } from "../server/session";
import { settings } from "../settings";
import { notify } from "../ui/toast-store";

/**
 * Adds songs from elsewhere on the phone (Downloads, another app's files)
 * to the library: the user picks audio files, each goes under "Uploads/".
 * With a server it's sent as is to the server (which keeps its own copy
 * when it already has the same audio); without one it's copied into the
 * music folder.
 */

const FOLDER = "Uploads";
const EXTENSIONS = ["mp3", "flac", "wav", "ogg", "oga", "m4a", "aac", "aiff", "aif"];
const EXTENSION_FOR_TYPE: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "aac",
    "audio/aiff": "aiff",
    "audio/x-aiff": "aiff",
};

interface UploadState {
    /** While sending: how many of how many, and the file being sent. */
    progress: { done: number; total: number; current: string } | null;
    /** How the last batch went. */
    last: string | null;
}

export const useUploads = create<UploadState>(() => ({ progress: null, last: null }));

/** A file name the server accepts: no folders or leading dot, with an audio extension. */
function serverName(file: DocumentPickerAsset): string | null {
    let name = (file.name || "")
        .split(/[/\\:]/)
        .pop()!
        .replace(/^\.+/, "")
        .trim();
    const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
    if (ext && EXTENSIONS.includes(ext)) return name;
    const fromType = EXTENSION_FOR_TYPE[(file.mimeType ?? "").toLowerCase()];
    if (!fromType) return null;
    if (!name) name = `Song ${Date.now()}`;
    return `${name}.${fromType}`;
}

function errorMessage(body: string): string {
    try {
        const message = (JSON.parse(body) as { error?: { message?: string } }).error?.message;
        if (message) return message;
    } catch {
        // Not JSON.
    }
    return "The server refused the file.";
}

/** Copies picked songs into `<music folder>/Uploads/`. Returns how many were added. */
async function copyIntoFolder(files: DocumentPickerAsset[], failures: string[]): Promise<number> {
    if (!(await ensureFolderPermission(true))) {
        failures.push("The app needs to see your music to add songs to it.");
        return 0;
    }
    const folder = settings().musicFolder ?? chooseDefaultMusicFolder();
    if (!(await ensureFolderWritable(folder))) {
        failures.push(`The app can't save songs in ${folder}: allow “All files access”, or choose a folder in Music.`);
        return 0;
    }
    const added: string[] = [];
    for (const [index, file] of files.entries()) {
        const name = serverName(file);
        useUploads.setState({ progress: { done: index, total: files.length, current: name ?? file.name } });
        if (!name) {
            failures.push(`${file.name}: not a format the app can play`);
            continue;
        }
        try {
            const path = `${folder}/${FOLDER}/${name}`;
            const target = new File(fileUri(path));
            if (target.exists) continue;
            if (!target.parentDirectory.exists) target.parentDirectory.create({ intermediates: true, idempotent: true });
            new File(file.uri).copy(target);
            added.push(path);
        } catch (error) {
            failures.push(`${name}: ${String(error instanceof Error ? error.message : error)}`);
        }
    }
    if (added.length > 0) await Core.scanFiles(added).catch(() => []);
    return added.length;
}

/** Sends picked songs to the server's "Uploads/". */
async function sendToServer(files: DocumentPickerAsset[], failures: string[]): Promise<{ added: number; existing: number }> {
    let added = 0;
    let existing = 0;
    // The picker sent the app to the background, which can drop the
    // tunnel: wait for the reconnect that coming back starts.
    await connectServer();
    const client = await serverClient();
    for (const [index, file] of files.entries()) {
        const name = serverName(file);
        useUploads.setState({ progress: { done: index, total: files.length, current: name ?? file.name } });
        if (!name) {
            failures.push(`${file.name}: not a format the server can play`);
            continue;
        }
        try {
            const result = await new File(file.uri).upload(client.libraryUploadUrl(`${FOLDER}/${name}`), {
                httpMethod: "PUT",
                headers: { ...client.authHeaders(), "Content-Type": "application/octet-stream" },
            });
            if (result.status === 201) added++;
            else if (result.status === 200) existing++;
            else failures.push(`${name}: ${errorMessage(result.body)}`);
        } catch (error) {
            failures.push(`${name}: ${describeServerError(error)}`);
        }
    }
    return { added, existing };
}

/** Opens the system picker and adds the chosen songs: to the server, or the music folder. */
export async function uploadFromPhone(): Promise<void> {
    if (useUploads.getState().progress) return;

    // Copied into the cache, so each has a plain file to send (and its real name).
    let files: DocumentPickerAsset[];
    try {
        const picked = await getDocumentAsync({ type: "audio/*", multiple: true, copyToCacheDirectory: true });
        if (picked.canceled) return;
        files = picked.assets;
    } catch (error) {
        notify(`Couldn't open your files: ${String(error)}`);
        return;
    }
    if (files.length === 0) return;

    let added = 0;
    let existing = 0;
    const failures: string[] = [];
    useUploads.setState({ progress: { done: 0, total: files.length, current: "" } });

    try {
        if (settings().server) {
            ({ added, existing } = await sendToServer(files, failures));
        } else {
            added = await copyIntoFolder(files, failures);
        }
    } catch (error) {
        failures.push(describeServerError(error));
    } finally {
        useUploads.setState({ progress: null });
        for (const file of files) {
            try {
                new File(file.uri).delete();
            } catch {
                // Already gone; the system clears the cache anyway.
            }
        }
    }

    if (added > 0) void refreshLibrary();
    const parts = [
        added > 0 && `${added} added`,
        existing > 0 && `${existing} already in your library`,
        failures.length > 0 && `${failures.length} failed`,
    ].filter(Boolean);
    const summary = parts.join(" · ") + (failures.length > 0 ? `\n${failures.slice(0, 3).join("\n")}` : "");
    useUploads.setState({ last: summary });
    notify(summary);
    if (failures.length > 0) console.warn("Uploads failed:", failures);
}
