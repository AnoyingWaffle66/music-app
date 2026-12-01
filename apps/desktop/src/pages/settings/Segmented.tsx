interface SegmentedProps<T extends string | number> {
    label: string;
    options: readonly { value: T; label: string }[];
    value: T;
    disabled?: boolean;
    onChange: (value: T) => void;
}

/** A small row of mutually exclusive buttons. */
export function Segmented<T extends string | number>({
    label,
    options,
    value,
    disabled,
    onChange,
}: SegmentedProps<T>) {
    return (
        <div className="settings-segmented" role="radiogroup" aria-label={label}>
            {options.map(option => (
                <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={option.value === value}
                    disabled={disabled}
                    className={
                        option.value === value
                            ? "settings-segmented__option settings-segmented__option--selected"
                            : "settings-segmented__option"
                    }
                    onClick={() => onChange(option.value)}
                >
                    {option.label}
                </button>
            ))}
        </div>
    );
}
