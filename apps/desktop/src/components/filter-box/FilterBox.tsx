import { useDeferredValue, useMemo, useState, type Ref } from "react";
import { SearchIcon } from "../icons/icons";
import "../../pages/pages.css";

/** Every word of the filter must appear in an item's text (case ignored). */
export function useFilter<T>(items: T[], text: (item: T) => string) {
    const [filter, setFilter] = useState("");
    const deferred = useDeferredValue(filter);

    const shown = useMemo(() => {
        const words = deferred.toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length === 0) return items;
        return items.filter(item => {
            const haystack = text(item).toLowerCase();
            return words.every(word => haystack.includes(word));
        });
    }, [items, deferred, text]);

    return { filter, setFilter, shown, filtering: deferred.trim() !== "" };
}

interface FilterBoxProps {
    value: string;
    onChange: (value: string) => void;
    label: string;
    inputRef?: Ref<HTMLInputElement>;
    className?: string;
}

export function FilterBox({ value, onChange, label, inputRef, className }: FilterBoxProps) {
    return (
        <label className={`search-box ${className ?? ""}`}>
            <SearchIcon />
            <input
                ref={inputRef}
                type="search"
                placeholder={label}
                value={value}
                onChange={event => onChange(event.target.value)}
                onKeyDown={event => {
                    if (event.key === "Escape" && value) {
                        event.stopPropagation();
                        onChange("");
                    }
                }}
                aria-label={label}
            />
        </label>
    );
}
