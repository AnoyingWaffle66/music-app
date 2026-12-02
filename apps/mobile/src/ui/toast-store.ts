import { create } from "zustand";

interface ToastState {
    message: string | null;
    id: number;
}

/** A short message at the bottom of the screen. */
export const useToast = create<ToastState>(() => ({ message: null, id: 0 }));

let timer: ReturnType<typeof setTimeout> | null = null;

export function notify(message: string): void {
    if (timer) clearTimeout(timer);
    useToast.setState(state => ({ message, id: state.id + 1 }));
    timer = setTimeout(() => useToast.setState({ message: null }), 3500);
}
