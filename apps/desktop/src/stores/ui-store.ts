import { create } from "zustand";

/* ---------- Navigation ---------- */

export type Page =
    | { name: "songs" }
    | { name: "playlists" }
    | { name: "playlist"; playlistId: string }
    | { name: "liked" }
    | { name: "player" }
    | { name: "downloads" }
    | { name: "settings" };

interface NavigationState {
    page: Page;
    /** Whether the queue panel on the Player page is expanded. */
    queueVisible: boolean;
    navigate: (page: Page) => void;
    toggleQueue: () => void;
    /** Opens the Player page with the queue expanded. */
    showQueue: () => void;
}

export const useNavigationStore = create<NavigationState>(set => ({
    page: { name: "songs" },
    queueVisible: false,
    navigate: page => set({ page }),
    toggleQueue: () => set(state => ({ queueVisible: !state.queueVisible })),
    showQueue: () => set({ page: { name: "player" }, queueVisible: true }),
}));

export const navigate = (page: Page) => useNavigationStore.getState().navigate(page);

/* ---------- Toasts ---------- */

interface Toast {
    id: number;
    message: string;
}

interface ToastState {
    toasts: Toast[];
    dismiss: (id: number) => void;
}

const TOAST_DURATION_MS = 3000;
let nextToastId = 0;

export const useToastStore = create<ToastState>(set => ({
    toasts: [],
    dismiss: id => set(state => ({ toasts: state.toasts.filter(t => t.id !== id) })),
}));

/**
 * Shows a short, self-dismissing message at the bottom of the window. A new
 * message replaces the previous one rather than stacking.
 */
export function notify(message: string): void {
    const id = ++nextToastId;

    useToastStore.setState({ toasts: [{ id, message }] });
    setTimeout(() => useToastStore.getState().dismiss(id), TOAST_DURATION_MS);
}

/* ---------- Dialogs ---------- */

export type DialogRequest =
    | {
          type: "confirm";
          title: string;
          message: string;
          confirmLabel: string;
          destructive?: boolean;
          resolve: (confirmed: boolean) => void;
      }
    | {
          type: "prompt";
          title: string;
          initialValue: string;
          placeholder?: string;
          confirmLabel: string;
          resolve: (value: string | null) => void;
      }
    | { type: "addToPlaylist"; trackIds: string[] };

interface DialogState {
    dialog: DialogRequest | null;
    close: () => void;
}

export const useDialogStore = create<DialogState>(set => ({
    dialog: null,
    close: () => set({ dialog: null }),
}));

/** Opening a dialog while another is open cancels the first one. */
function openDialog(dialog: DialogRequest) {
    const previous = useDialogStore.getState().dialog;

    if (previous?.type === "confirm") previous.resolve(false);
    if (previous?.type === "prompt") previous.resolve(null);

    useDialogStore.setState({ dialog });
}

export function confirmDialog(options: {
    title: string;
    message: string;
    confirmLabel: string;
    destructive?: boolean;
}): Promise<boolean> {
    return new Promise(resolve => openDialog({ type: "confirm", ...options, resolve }));
}

/** Resolves with the trimmed text, or null if cancelled. */
export function promptDialog(options: {
    title: string;
    initialValue?: string;
    placeholder?: string;
    confirmLabel: string;
}): Promise<string | null> {
    return new Promise(resolve =>
        openDialog({
            type: "prompt",
            initialValue: "",
            ...options,
            resolve,
        })
    );
}

export function openAddToPlaylist(trackIds: string[]): void {
    openDialog({ type: "addToPlaylist", trackIds });
}
