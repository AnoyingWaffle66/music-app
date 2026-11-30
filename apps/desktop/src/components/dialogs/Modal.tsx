import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./dialogs.css";

interface ModalProps {
    title: string;
    onClose: () => void;
    /** Extra class on the dialog box, e.g. to make it wider. */
    className?: string;
    children: ReactNode;
}

/**
 * Centered modal over a dimmed backdrop. Escape or clicking the backdrop
 * closes it; focus moves into the dialog on open and back afterwards.
 */
export function Modal({ title, onClose, className, children }: ModalProps) {
    const dialogRef = useRef<HTMLDivElement>(null);
    const onCloseRef = useRef(onClose);

    onCloseRef.current = onClose;

    useEffect(() => {
        const previouslyFocused = document.activeElement as HTMLElement | null;

        dialogRef.current
            ?.querySelector<HTMLElement>("input, button:not(:disabled)")
            ?.focus();

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                onCloseRef.current();
            }
        };

        document.addEventListener("keydown", handleKeyDown);

        return () => {
            document.removeEventListener("keydown", handleKeyDown);
            previouslyFocused?.focus?.();
        };
    }, []);

    return createPortal(
        <div
            className="modal-backdrop"
            onPointerDown={event => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div
                ref={dialogRef}
                className={className ? `modal ${className}` : "modal"}
                role="dialog"
                aria-modal="true"
                aria-label={title}
            >
                <h2 className="modal__title">{title}</h2>
                {children}
            </div>
        </div>,
        document.body
    );
}
