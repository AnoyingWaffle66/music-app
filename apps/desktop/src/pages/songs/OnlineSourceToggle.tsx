import type { OnlineSource } from "@music/shared-types";
import "./OnlineSourceToggle.css";

const SOURCES: { value: OnlineSource; label: string }[] = [
    { value: "deezer", label: "Deezer" },
    { value: "musicbrainz", label: "MusicBrainz" },
];

interface OnlineSourceToggleProps {
    /** The source shown as picked: the user's pick, else the one the results came from. */
    value: OnlineSource | null;
    onChange: (source: OnlineSource) => void;
}

/** Switches online search between Deezer and MusicBrainz. */
export function OnlineSourceToggle({ value, onChange }: OnlineSourceToggleProps) {
    return (
        <div className="online-source" role="radiogroup" aria-label="Search on">
            {SOURCES.map(source => (
                <button
                    key={source.value}
                    type="button"
                    role="radio"
                    aria-checked={value === source.value}
                    className="online-source__option"
                    onClick={() => onChange(source.value)}
                >
                    {source.label}
                </button>
            ))}
        </div>
    );
}
