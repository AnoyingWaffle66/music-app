import { create } from "zustand";

export interface PromptOptions {
    /** The confirm button's label (default "Save"). */
    confirm?: string;
    keyboard?: "default" | "url";
}

/** A one-field text prompt (Android has no built-in one). */
interface PromptState {
    options: PromptOptions;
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
    options: {},
    onSubmit: null,
    seq: 0,
}));

export function promptText(
    title: string,
    label: string,
    value: string,
    onSubmit: (value: string) => void | Promise<void>,
    options: PromptOptions = {},
): void {
    usePrompt.setState(state => ({
        options,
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
