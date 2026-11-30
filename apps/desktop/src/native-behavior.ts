/** Elements that keep the WebView's own menu (cut / copy / paste). */
export const EDITABLE_SELECTOR = "input, textarea, [contenteditable]:not([contenteditable='false'])";

/**
 * Suppresses the WebView's right-click menu everywhere except text fields, so
 * the app feels native. Elements with their own menu open it from their
 * onContextMenu handler; React's handlers run before this listener.
 */
export function disableNativeContextMenu(): void {
    document.addEventListener("contextmenu", event => {
        const target = event.target as Element | null;

        if (target?.closest(EDITABLE_SELECTOR)) return;

        event.preventDefault();
    });
}
