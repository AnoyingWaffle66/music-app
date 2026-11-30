import { useState } from "react";
import { useDialogStore, useToastStore } from "../../stores/ui-store";
import { Modal } from "./Modal";
import { AddToPlaylistDialog } from "./AddToPlaylistDialog";

/** Renders whichever dialog is open (at most one) plus the toast stack. */
export function DialogHost() {
    const dialog = useDialogStore(state => state.dialog);
    const close = useDialogStore(state => state.close);

    return (
        <>
            {dialog?.type === "confirm" && (
                <ConfirmDialog
                    key={dialog.title + dialog.message}
                    {...dialog}
                    onDone={confirmed => {
                        close();
                        dialog.resolve(confirmed);
                    }}
                />
            )}

            {dialog?.type === "prompt" && (
                <PromptDialog
                    key={dialog.title}
                    {...dialog}
                    onDone={value => {
                        close();
                        dialog.resolve(value);
                    }}
                />
            )}

            {dialog?.type === "addToPlaylist" && (
                <AddToPlaylistDialog trackIds={dialog.trackIds} onClose={close} />
            )}

            <Toasts />
        </>
    );
}

function ConfirmDialog({
    title,
    message,
    confirmLabel,
    destructive,
    onDone,
}: {
    title: string;
    message: string;
    confirmLabel: string;
    destructive?: boolean;
    onDone: (confirmed: boolean) => void;
}) {
    return (
        <Modal title={title} onClose={() => onDone(false)}>
            <p className="modal__message">{message}</p>

            <div className="modal__actions">
                <button className="button button--secondary" onClick={() => onDone(false)}>
                    Cancel
                </button>
                <button
                    className={`button ${destructive ? "button--danger" : "button--primary"}`}
                    onClick={() => onDone(true)}
                >
                    {confirmLabel}
                </button>
            </div>
        </Modal>
    );
}

function PromptDialog({
    title,
    initialValue,
    placeholder,
    confirmLabel,
    onDone,
}: {
    title: string;
    initialValue: string;
    placeholder?: string;
    confirmLabel: string;
    onDone: (value: string | null) => void;
}) {
    const [value, setValue] = useState(initialValue);
    const trimmed = value.trim();

    return (
        <Modal title={title} onClose={() => onDone(null)}>
            <form
                onSubmit={event => {
                    event.preventDefault();
                    if (trimmed) onDone(trimmed);
                }}
            >
                <input
                    className="text-input"
                    value={value}
                    placeholder={placeholder}
                    maxLength={100}
                    onChange={event => setValue(event.target.value)}
                    onFocus={event => event.currentTarget.select()}
                />

                <div className="modal__actions">
                    <button
                        type="button"
                        className="button button--secondary"
                        onClick={() => onDone(null)}
                    >
                        Cancel
                    </button>
                    <button type="submit" className="button button--primary" disabled={!trimmed}>
                        {confirmLabel}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

function Toasts() {
    const toasts = useToastStore(state => state.toasts);

    if (toasts.length === 0) return null;

    return (
        <div className="toasts" role="status" aria-live="polite">
            {toasts.map(toast => (
                <div key={toast.id} className="toast">
                    {toast.message}
                </div>
            ))}
        </div>
    );
}
