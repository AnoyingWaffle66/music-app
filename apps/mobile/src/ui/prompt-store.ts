import { create } from "zustand";

/** A one-field text prompt (Android has no built-in one). */
interface PromptState {
    title: string;
    label: string;
    value: string;
    onSubmit: ((value: string) => void | Promise<void>) | null;
    /** Bumped per prompt, so its field starts from `value`. */
    seq: number;
}

export const usePrompt = create<PromptState>(() => ({
    title: "",
    label: "",
    value: "",
    onSubmit: null,
    seq: 0,
}));

export function promptText(title: string, label: string, value: string, onSubmit: (value: string) => void | Promise<void>): void {
    usePrompt.setState(state => ({
        title,
        label,
        value,
        onSubmit,
        seq: state.seq + 1,
    }));
}

export function closePrompt(): void {
    usePrompt.setState({ onSubmit: null });
}
