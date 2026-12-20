import { Alert } from "react-native";
import { fs } from "../../test/fake-file-system";
import { core } from "../../test/fake-native";
import { settings, updateSettings } from "../settings";
import {
    chooseDefaultMusicFolder,
    confirmMusicFolder,
    ensureFolderPermission,
    ensureFolderWritable,
    fileUri,
    folderPath,
    isFolderTrack,
    pickMusicFolder,
    relativeTo,
    safeRelativePath,
    scanFolder,
    treeUriToPath,
    unwritableFolderError,
    useFolder,
} from "./folder";

const denied = { granted: false, canAskAgain: true, status: "denied" as const };
/** Answers Android's "All files access" question with the button labelled `label`. */
const answerAlert = (label: string | null) =>
    jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons, options) => {
        if (label === null) options?.onDismiss?.();
        else buttons?.find(b => b.text === label)?.onPress?.();
    });

beforeEach(() => {
    useFolder.setState({ paths: new Map(), permission: "unknown" });
    updateSettings({ musicFolder: null, musicFolderConfirmed: false });
});
afterEach(() => jest.restoreAllMocks());

describe("paths", () => {
    it("turns paths into file uris and relative paths", () => {
        expect(fileUri("/storage/My Music/a#1.m4a")).toBe("file:///storage/My%20Music/a%231.m4a");
        expect(relativeTo("/storage/Music/", "/storage/Music/Band/a.m4a")).toBe("Band/a.m4a");
        expect(relativeTo("/storage/Music", "/elsewhere/a.m4a")).toBe("elsewhere/a.m4a");
    });

    it("accepts only relative paths that stay inside the folder", () => {
        expect(safeRelativePath("Band\\Album/a.m4a")).toBe("Band/Album/a.m4a");
        for (const bad of ["", "/abs", "a/../b", "./a", "a//b", "a/\0b"]) expect(safeRelativePath(bad)).toBeNull();
    });

    it("reads a picked folder's volume and path", () => {
        expect(treeUriToPath("content://x/tree/primary%3AMusic%2FRock")).toBe("/storage/emulated/0/Music/Rock");
        expect(treeUriToPath("content://x/tree/primary%3A")).toBe("/storage/emulated/0");
        expect(treeUriToPath("content://x/tree/1A2B-3C4D%3AAudio")).toBe("/storage/1A2B-3C4D/Audio");
        expect(treeUriToPath("content://x/tree/%3AMusic")).toBeNull();
        expect(treeUriToPath("content://x/document/1")).toBeNull();
    });

    it("tells folder songs from server songs", () => {
        expect(isFolderTrack({ id: "a", title: "a", sourceId: "s", uri: "/m/a.m4a" })).toBe(true);
        expect(isFolderTrack({ id: "a", title: "a", sourceId: "s", uri: "a.m4a" })).toBe(false);
        expect(unwritableFolderError("/x").message).toContain("Can't save songs in /x");
    });
});

describe("permission", () => {
    it("asks for Music and audio when allowed to", async () => {
        core.native.getAudioPermission.mockResolvedValueOnce(denied);
        await expect(ensureFolderPermission(true)).resolves.toBe(true);
        expect(core.native.requestAudioPermission).toHaveBeenCalled();
        expect(useFolder.getState().permission).toBe("granted");
    });

    it("doesn't ask when told not to, or when Android won't", async () => {
        core.native.getAudioPermission.mockResolvedValueOnce(denied);
        await expect(ensureFolderPermission(false)).resolves.toBe(false);
        core.native.getAudioPermission.mockResolvedValueOnce({ ...denied, canAskAgain: false });
        await expect(ensureFolderPermission(true)).resolves.toBe(false);
        expect(core.native.requestAudioPermission).not.toHaveBeenCalled();
        expect(useFolder.getState().permission).toBe("denied");
    });
});

describe("saving into a folder", () => {
    it("remembers a folder it can save into", async () => {
        await expect(ensureFolderWritable("/storage/Music")).resolves.toBe(true);
        await expect(ensureFolderWritable("/storage/Music")).resolves.toBe(true);
        expect(core.native.canWriteFolder).toHaveBeenCalledTimes(1);
    });

    it("asks for All files access once for a batch, and checks again after", async () => {
        const alert = answerAlert("Continue");
        core.native.canWriteFolder.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
        core.native.hasAllFilesAccess.mockReturnValue(false);
        const [a, b] = [ensureFolderWritable("/storage/Other"), ensureFolderWritable("/storage/Other")];
        await expect(a).resolves.toBe(true);
        await expect(b).resolves.toBe(true);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(core.native.requestAllFilesAccess).toHaveBeenCalledTimes(1);
        core.native.hasAllFilesAccess.mockReturnValue(true);
    });

    it("gives up when the user says no, or it still can't save", async () => {
        core.native.hasAllFilesAccess.mockReturnValue(false);
        core.native.canWriteFolder.mockResolvedValue(false);
        answerAlert("Not now");
        await expect(ensureFolderWritable("/a")).resolves.toBe(false);
        answerAlert(null);
        await expect(ensureFolderWritable("/b")).resolves.toBe(false);
        answerAlert("Continue");
        await expect(ensureFolderWritable("/c")).resolves.toBe(false);
        // Without asking, or with access already on, it's just no.
        await expect(ensureFolderWritable("/d", false)).resolves.toBe(false);
        core.native.hasAllFilesAccess.mockReturnValue(true);
        await expect(ensureFolderWritable("/e")).resolves.toBe(false);
        core.native.canWriteFolder.mockResolvedValue(true);
    });
});

describe("choosing the folder", () => {
    it("uses a picked folder and asks to save there", async () => {
        fs.pick = async initial => (expect(initial).toContain("primary%3AMusic"), { uri: "content://x/tree/primary%3ASongs" });
        await expect(pickMusicFolder()).resolves.toBe("/storage/emulated/0/Songs");
        // Picking it is the user's confirmation, once the app may save there.
        expect(settings()).toMatchObject({ musicFolder: "/storage/emulated/0/Songs", musicFolderConfirmed: true });
        expect(core.native.canWriteFolder).toHaveBeenCalledWith("/storage/emulated/0/Songs");
    });

    it("keeps a picked folder it may not save into, unconfirmed", async () => {
        fs.pick = async () => ({ uri: "content://x/tree/primary%3AReadOnly" });
        core.native.canWriteFolder.mockResolvedValueOnce(false);
        core.native.hasAllFilesAccess.mockReturnValueOnce(true);
        await expect(pickMusicFolder()).resolves.toBe("/storage/emulated/0/ReadOnly");
        expect(settings()).toMatchObject({ musicFolder: "/storage/emulated/0/ReadOnly", musicFolderConfirmed: false });
    });

    it("picks nothing when cancelled, refused, or not on a storage volume", async () => {
        await expect(pickMusicFolder()).resolves.toBeNull();
        fs.pick = async () => ({ uri: "content://x/document/1" });
        await expect(pickMusicFolder()).resolves.toBeNull();
        core.native.getAudioPermission.mockResolvedValueOnce(denied);
        core.native.requestAudioPermission.mockResolvedValueOnce(denied);
        await expect(pickMusicFolder()).resolves.toBeNull();
        expect(settings().musicFolder).toBeNull();
    });

    it("uses the phone's Music folder by default, confirmed only when the user chose it", () => {
        expect(chooseDefaultMusicFolder()).toBe("/storage/emulated/0/Music");
        expect(settings()).toMatchObject({ musicFolder: "/storage/emulated/0/Music", musicFolderConfirmed: false });
        chooseDefaultMusicFolder(true);
        expect(settings().musicFolderConfirmed).toBe(true);
    });
});

describe("confirming where songs go", () => {
    /** Answers "Where should your songs go?" with each label in turn (null: dismissed). */
    function answers(...labels: (string | null)[]) {
        const asked: string[] = [];
        jest.spyOn(Alert, "alert").mockImplementation((title, message, buttons, options) => {
            expect(title).toBe("Where should your songs go?");
            asked.push(message!);
            const label = labels.shift();
            if (label === null || label === undefined) options?.onDismiss?.();
            else buttons?.find(b => b.text === label)?.onPress?.();
        });
        return asked;
    }

    it("asks the first time, suggesting the phone's Music folder, and remembers the answer", async () => {
        const asked = answers("Use this folder");
        await expect(confirmMusicFolder()).resolves.toBe("/storage/emulated/0/Music");
        expect(asked[0]).toContain("/storage/emulated/0/Music");
        expect(settings()).toMatchObject({ musicFolder: "/storage/emulated/0/Music", musicFolderConfirmed: true });
        // Asked once: after that, no question.
        await expect(confirmMusicFolder()).resolves.toBe("/storage/emulated/0/Music");
        expect(asked).toHaveLength(1);
    });

    it("suggests the folder already in use", async () => {
        updateSettings({ musicFolder: "/storage/emulated/0/Mine" });
        const asked = answers("Use this folder");
        await expect(confirmMusicFolder()).resolves.toBe("/storage/emulated/0/Mine");
        expect(asked[0]).toContain("/storage/emulated/0/Mine");
    });

    it("asks once for downloads started together", async () => {
        const asked = answers("Use this folder");
        const [a, b] = [confirmMusicFolder(), confirmMusicFolder()];
        await expect(a).resolves.toBe("/storage/emulated/0/Music");
        await expect(b).resolves.toBe("/storage/emulated/0/Music");
        expect(asked).toHaveLength(1);
    });

    it("lets the user choose another folder, showing it again to confirm", async () => {
        fs.pick = async () => ({ uri: "content://x/tree/primary%3APicked" });
        const asked = answers("Choose…", "Use this folder");
        await expect(confirmMusicFolder()).resolves.toBe("/storage/emulated/0/Picked");
        expect(asked[1]).toContain("/storage/emulated/0/Picked");
        expect(settings()).toMatchObject({ musicFolder: "/storage/emulated/0/Picked", musicFolderConfirmed: true });
    });

    it("keeps the last folder when the picker is cancelled", async () => {
        const asked = answers("Choose…", "Use this folder");
        await expect(confirmMusicFolder()).resolves.toBe("/storage/emulated/0/Music");
        expect(asked[1]).toContain("/storage/emulated/0/Music");
    });

    it("saves nothing when the user cancels or dismisses the question", async () => {
        answers("Cancel");
        await expect(confirmMusicFolder()).rejects.toThrow("No folder was chosen for your songs, so nothing was saved.");
        answers(null);
        await expect(confirmMusicFolder()).rejects.toThrow("No folder was chosen");
        expect(settings().musicFolderConfirmed).toBe(false);
    });

    it("asks again after Music and audio was taken away", async () => {
        updateSettings({ musicFolder: "/storage/emulated/0/Music", musicFolderConfirmed: true });
        core.native.getAudioPermission.mockResolvedValueOnce({ granted: false, canAskAgain: false, status: "denied" });
        await expect(confirmMusicFolder()).rejects.toThrow("The app needs “Music and audio” to save songs");
        expect(settings().musicFolderConfirmed).toBe(false);
    });

    it("won't save where the app can't write", async () => {
        updateSettings({ musicFolder: "/storage/Locked2", musicFolderConfirmed: true });
        core.native.canWriteFolder.mockResolvedValueOnce(false);
        core.native.hasAllFilesAccess.mockReturnValueOnce(true);
        await expect(confirmMusicFolder()).rejects.toThrow("Can't save songs in /storage/Locked2");
        expect(settings().musicFolderConfirmed).toBe(false);
    });
});

describe("scanning", () => {
    it("scans the folder and remembers where each song is", async () => {
        updateSettings({ musicFolder: "/storage/Music" });
        core.handle("scanMusicFolder", args => (expect(args).toEqual({ path: "/storage/Music" }), [{ id: "a", title: "a", sourceId: "s", uri: "/storage/Music/a.m4a" }]));
        expect(await scanFolder()).toHaveLength(1);
        expect(folderPath("a")).toBe("/storage/Music/a.m4a");
        expect(folderPath("b")).toBeNull();
    });

    it("is empty without a folder or permission", async () => {
        useFolder.setState({ paths: new Map([["a", "/x"]]) });
        await expect(scanFolder()).resolves.toEqual([]);
        expect(useFolder.getState().paths.size).toBe(0);
        updateSettings({ musicFolder: "/storage/Music" });
        core.native.getAudioPermission.mockResolvedValueOnce(denied);
        await expect(scanFolder()).resolves.toEqual([]);
    });
});
