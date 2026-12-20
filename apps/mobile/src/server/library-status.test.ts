const mockClient = { libraryStatus: jest.fn() };
jest.mock("./session", () => ({ serverClient: jest.fn(async () => mockClient) }));
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));

import { serverClient } from "./session";
import { applyLibraryStatus, forgetLibraryStatus, loadLibraryStatus, useServerFolderProblem } from "./library-status";

const status = { libraryPath: "/music", scanning: false, trackCount: 3, scannedAt: 1, error: null };
const problem = "The music folder /mnt/music can't be read.";
const current = () => useServerFolderProblem.getState().problem;

beforeEach(() => {
    jest.clearAllMocks();
    forgetLibraryStatus();
});

describe("applyLibraryStatus", () => {
    it("has no problem with a readable folder, or with a server too old to say", () => {
        applyLibraryStatus(status);
        applyLibraryStatus({ ...status, folderProblem: null });
        expect(current()).toBeNull();
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("warns once when the folder drops out, and again after it was back", () => {
        applyLibraryStatus({ ...status, folderProblem: problem });
        applyLibraryStatus({ ...status, folderProblem: problem });
        expect(current()).toBe(problem);
        expect(mockNotify).toHaveBeenCalledTimes(1);
        expect(mockNotify).toHaveBeenCalledWith(problem);
        applyLibraryStatus(status);
        expect(current()).toBeNull();
        applyLibraryStatus({ ...status, folderProblem: problem });
        expect(mockNotify).toHaveBeenCalledTimes(2);
    });

    it("ignores a status it can't read", () => {
        applyLibraryStatus({ ...status, folderProblem: problem });
        applyLibraryStatus({ scanning: "yes" });
        applyLibraryStatus(null);
        expect(current()).toBe(problem);
    });
});

describe("loadLibraryStatus", () => {
    it("fetches the status from the server", async () => {
        mockClient.libraryStatus.mockResolvedValue({ ...status, folderProblem: problem });
        await loadLibraryStatus();
        expect(current()).toBe(problem);
        expect(mockNotify).toHaveBeenCalledWith(problem);
    });

    it("leaves it for the next connection when offline", async () => {
        (serverClient as jest.Mock).mockRejectedValueOnce(new Error("offline"));
        await expect(loadLibraryStatus()).resolves.toBeUndefined();
        mockClient.libraryStatus.mockRejectedValueOnce(new Error("timeout"));
        await expect(loadLibraryStatus()).resolves.toBeUndefined();
        expect(current()).toBeNull();
    });
});

describe("forgetLibraryStatus", () => {
    it("clears the problem, so a new server warns afresh", () => {
        applyLibraryStatus({ ...status, folderProblem: problem });
        forgetLibraryStatus();
        expect(current()).toBeNull();
        applyLibraryStatus({ ...status, folderProblem: problem });
        expect(mockNotify).toHaveBeenCalledTimes(2);
    });
});
