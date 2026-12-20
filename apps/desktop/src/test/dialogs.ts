import { vi } from "vitest";
import { useDialogStore, type DialogRequest } from "../stores/ui-store";

/** Waits for a dialog to open and returns it. */
export async function nextDialog(): Promise<DialogRequest> {
    await vi.waitFor(() => {
        if (!useDialogStore.getState().dialog) throw new Error("no dialog yet");
    });
    return useDialogStore.getState().dialog!;
}

/** Answers the open (or next) confirm or prompt dialog. */
export async function answer(value: boolean | string | null): Promise<Extract<DialogRequest, { type: "confirm" | "prompt" }>> {
    const dialog = await nextDialog();
    useDialogStore.setState({ dialog: null });
    if (dialog.type === "confirm") dialog.resolve(value as boolean);
    else if (dialog.type === "prompt") dialog.resolve(value as string | null);
    else throw new Error(`can't answer a ${dialog.type} dialog`);
    return dialog;
}
