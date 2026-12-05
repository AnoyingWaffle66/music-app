import { useState } from "react";
import { useDialogStore, useToastStore } from "../../stores/ui-store";
import { Modal } from "./Modal";
import { AddToPlaylistDialog } from "./AddToPlaylistDialog";
import { SHORTCUT_GROUPS } from "../../shortcuts";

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

            {dialog?.type === "shortcuts" && <ShortcutsDialog onClose={close} />}

            <Toasts />
        </>
    );
}

function ConfirmDialog({
    title,
    message,
    confirmLabel,
    declineLabel,
    destructive,
    onDone,
}: {
    title: string;
    message: string;
    confirmLabel: string;
    declineLabel?: string;
    destructive?: boolean;
    onDone: (choice: boolean | null) => void;
}) {
    return (
        <Modal title={title} onClose={() => onDone(null)}>
            <p className="modal__message">{message}</p>

            <div className="modal__actions">
                <button className="button button--secondary" onClick={() => onDone(null)}>
                    Cancel
                </button>
                {declineLabel && (
                    <button className="button button--secondary" onClick={() => onDone(false)}>
                        {declineLabel}
                    </button>
                )}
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
    message,
    initialValue,
    placeholder,
    maxLength = 100,
    isValid,
    confirmLabel,
    onDone,
}: {
    title: string;
    message?: string;
    initialValue: string;
    placeholder?: string;
    maxLength?: number;
    isValid?: (value: string) => boolean;
    confirmLabel: string;
    onDone: (value: string | null) => void;
}) {
    const [value, setValue] = useState(initialValue);
    const trimmed = value.trim();
    const valid = trimmed !== "" && (isValid?.(trimmed) ?? true);

    return (
        <Modal title={title} onClose={() => onDone(null)}>
            <form
                onSubmit={event => {
                    event.preventDefault();
                    if (valid) onDone(trimmed);
                }}
            >
                {message && <p className="modal__message">{message}</p>}

                <input
                    className="text-input"
                    value={value}
                    placeholder={placeholder}
                    maxLength={maxLength}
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
                    <button type="submit" className="button button--primary" disabled={!valid}>
                        {confirmLabel}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

function ShortcutsDialog({ onClose }: { onClose: () => void }) {
    return (
        <Modal title="Keyboard shortcuts" className="modal--wide" onClose={onClose}>
            <div className="shortcuts">
                {SHORTCUT_GROUPS.map(group => (
                    <section key={group.title} className="shortcuts__group">
                        <h3 className="shortcuts__heading">{group.title}</h3>

                        <dl className="shortcuts__list">
                            {group.shortcuts.map(shortcut => (
                                <div key={shortcut.description} className="shortcuts__row">
                                    <dt className="shortcuts__keys">
                                        {shortcut.keys.map(key => (
                                            <kbd key={key} className="shortcuts__key">
                                                {key}
                                            </kbd>
                                        ))}
                                    </dt>
                                    <dd className="shortcuts__description">
                                        {shortcut.description}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </section>
                ))}
            </div>

            <div className="modal__actions">
                <button className="button button--secondary" onClick={onClose}>
                    Close
                </button>
            </div>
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
