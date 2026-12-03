import { create } from "zustand";
import { settings } from "../settings";

interface ToastState {
    message: string | null;
    id: number;
}

/** A short message at the top (or bottom) of the screen; see the Messages settings. */
export const useToast = create<ToastState>(() => ({ message: null, id: 0 }));

let timer: ReturnType<typeof setTimeout> | null = null;

function show(message: string): void {
    if (timer) clearTimeout(timer);
    useToast.setState(state => ({ message, id: state.id + 1 }));
    timer = setTimeout(() => useToast.setState({ message: null }), 3500);
}

/** Shows a message, unless messages are turned off in Settings. */
export function notify(message: string): void {
    if (settings().toasts) show(message);
}

/** Shows an example message, even with messages turned off: Settings' preview. */
export function previewToast(): void {
    show("This is how messages look");
}
