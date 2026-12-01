import type { ReactNode } from "react";

export interface IconButtonProps {
    /** Used for both the tooltip and the accessible name. */
    label: string;
    onClick: () => void;
    /**
     * Set for toggle buttons: adds the `active` class and `aria-pressed`.
     * Leave undefined for plain buttons.
     */
    active?: boolean;
    disabled?: boolean;
    className?: string;
    children: ReactNode;
}

export function IconButton({
    label,
    onClick,
    active,
    disabled,
    className,
    children,
}: IconButtonProps) {
    const classes = ["icon-button", className, active ? "active" : ""]
        .filter(Boolean)
        .join(" ");

    return (
        <button
            className={classes}
            onClick={onClick}
            disabled={disabled}
            title={label}
            aria-label={label}
            aria-pressed={active}
        >
            {children}
        </button>
    );
}
