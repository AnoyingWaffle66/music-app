import { useEffect } from "react";
import { goBack, goForward, useDialogStore } from "./stores/ui-store";

const MOUSE_BACK = 3;
const MOUSE_FORWARD = 4;

function isEditable(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;

    return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target.isContentEditable
    );
}

/** Mouse side buttons and Alt+Left/Right move through page history. */
export function useHistoryShortcuts(): void {
    useEffect(() => {
        // Stop the webview from running its own history on the side buttons.
        const suppress = (event: MouseEvent) => {
            if (event.button === MOUSE_BACK || event.button === MOUSE_FORWARD) {
                event.preventDefault();
            }
        };

        const handleMouseUp = (event: MouseEvent) => {
            if (event.button === MOUSE_BACK) {
                event.preventDefault();
                goBack();
            } else if (event.button === MOUSE_FORWARD) {
                event.preventDefault();
                goForward();
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            if (useDialogStore.getState().dialog || isEditable(event.target)) return;

            event.preventDefault();

            if (event.key === "ArrowLeft") goBack();
            else goForward();
        };

        window.addEventListener("mousedown", suppress);
        window.addEventListener("auxclick", suppress);
        window.addEventListener("mouseup", handleMouseUp);
        window.addEventListener("keydown", handleKeyDown);

        return () => {
            window.removeEventListener("mousedown", suppress);
            window.removeEventListener("auxclick", suppress);
            window.removeEventListener("mouseup", handleMouseUp);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, []);
}
