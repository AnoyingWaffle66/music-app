import { settingsSectionDomId } from "./settings-sections";
import { useState } from "react";
import Slider from "rc-slider";

import {
    CARD_POSITIONS,
    type BounceSpeed,
    IDLE_HIDE_MAX_SECONDS,
    IDLE_HIDE_MIN_SECONDS,
    type CardPosition,
    type IdleCardSettings,
    type IdleVisualizerSize,
} from "../../settings";
import {
    setIdleCardOption,
    setIdleHideEnabled,
    setIdleHideSeconds,
    setIdleVisualizerOption,
    useIdleSettingStore,
    useVisualizerSettingStore,
} from "../../stores/ui-store";
import { IdlePreview } from "./IdlePreview";
import { Segmented } from "./Segmented";

const SIZE_OPTIONS: { value: IdleVisualizerSize; label: string }[] = [
    { value: "small", label: "Small" },
    { value: "large", label: "Large" },
];

const BOUNCE_SPEED_OPTIONS: { value: BounceSpeed; label: string }[] = [
    { value: "slow", label: "Slow" },
    { value: "medium", label: "Medium" },
    { value: "fast", label: "Fast" },
];

const SLIDER_MIN = 5;
const SLIDER_MAX = 120;

const SLIDER_MARKS = {
    5: "5s",
    15: "15s",
    30: "30s",
    60: "1m",
    90: "1.5m",
    120: "2m",
};

const POSITION_LABELS: Record<CardPosition, string> = {
    "top-left": "Top left",
    top: "Top",
    "top-right": "Top right",
    left: "Left",
    center: "Center",
    right: "Right",
    "bottom-left": "Bottom left",
    bottom: "Bottom",
    "bottom-right": "Bottom right",
};

type CardToggle = Exclude<keyof IdleCardSettings, "position" | "bounceSpeed">;

const SIMPLIFIED_OPTIONS: { key: CardToggle; label: string }[] = [
    { key: "hideCover", label: "No cover art" },
    { key: "hideTitle", label: "No title" },
    { key: "hideArtist", label: "No artist name" },
    { key: "hideSource", label: "No “playing from”" },
    { key: "hideControls", label: "No controls" },
    { key: "hideProgress", label: "No progress bar" },
];

function CardCheckbox({
    option,
    label,
    disabled,
}: {
    option: CardToggle;
    label: string;
    disabled: boolean;
}) {
    const checked = useIdleSettingStore(state => state.idleCard[option]);

    return (
        <label className="settings-check">
            <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={event => setIdleCardOption({ [option]: event.target.checked })}
            />
            {label}
        </label>
    );
}

/** Options for the Player page's "Now Playing" card while idle. */
function IdleCardOptions({ disabled }: { disabled: boolean }) {
    const hideCard = useIdleSettingStore(state => state.idleCard.hideCard);
    const position = useIdleSettingStore(state => state.idleCard.position);
    const bounce = useIdleSettingStore(state => state.idleCard.bounce);
    const bounceSpeed = useIdleSettingStore(state => state.idleCard.bounceSpeed);
    const visualizer = useIdleSettingStore(state => state.idleVisualizer);
    const visualizerStyle = useVisualizerSettingStore(state => state.visualizer.style);

    // A large visualizer always hides the card.
    const largeVisualizer = visualizer.enabled && visualizer.size === "large";
    // The visualizer keeps the background blurred and dimmed.
    const backgroundDisabled = disabled || visualizer.enabled;
    // Position and the simplified card do nothing while the card is hidden.
    const cardDisabled = disabled || hideCard || largeVisualizer;
    // Inside the radial ring the card always stays centered.
    const ring = visualizer.enabled && visualizer.size === "small" && visualizerStyle === "radial";
    // A bouncing card has no fixed position.
    const positionDisabled = cardDisabled || bounce;

    // Only the innermost disabled group dims, so the opacity doesn't compound.
    const dim = (isDisabled: boolean, className: string) =>
        isDisabled && !disabled ? `${className} settings-idle--disabled` : className;

    return (
        <div className={disabled ? "settings-idle-card settings-idle--disabled" : "settings-idle-card"}>
            <h3 className="settings-card__subtitle">While idle</h3>
            <div className="settings-idle-card__columns">
                <div className={dim(visualizer.enabled, "settings-idle-card__group")}>
                    <span className="settings-idle-card__label">Background</span>
                    <CardCheckbox
                        option="unblurBackground"
                        label="Unblur the background"
                        disabled={backgroundDisabled}
                    />
                    <CardCheckbox
                        option="undimBackground"
                        label="Remove the background darkening"
                        disabled={backgroundDisabled}
                    />
                    {visualizer.enabled && (
                        <span className="settings-idle-card__note">
                            Kept blurred and dimmed while the visualizer shows.
                        </span>
                    )}
                </div>
            </div>

            <div className={dim(cardDisabled, "settings-idle-card__columns")}>
                <div className="settings-idle-card__group">
                    <span className="settings-idle-card__label" id="idle-card-position">
                        Card position
                    </span>
                    <div
                        className={dim(positionDisabled && !cardDisabled, "settings-position")}
                        role="radiogroup"
                        aria-labelledby="idle-card-position"
                    >
                        {CARD_POSITIONS.map(value => (
                            <button
                                key={value}
                                type="button"
                                role="radio"
                                aria-checked={position === value}
                                aria-label={POSITION_LABELS[value]}
                                title={POSITION_LABELS[value]}
                                disabled={positionDisabled}
                                className={
                                    position === value
                                        ? "settings-position__cell settings-position__cell--selected"
                                        : "settings-position__cell"
                                }
                                onClick={() => setIdleCardOption({ position: value })}
                            />
                        ))}
                    </div>

                    <CardCheckbox
                        option="bounce"
                        label="Bounce around the screen"
                        disabled={cardDisabled}
                    />
                    <Segmented
                        label="Bounce speed"
                        options={BOUNCE_SPEED_OPTIONS}
                        value={bounceSpeed}
                        disabled={cardDisabled || !bounce}
                        onChange={speed => setIdleCardOption({ bounceSpeed: speed })}
                    />
                    {bounce && ring && (
                        <span className="settings-idle-card__note">
                            The card stays inside the ring.
                        </span>
                    )}
                </div>

                <div className="settings-idle-card__group">
                    <span className="settings-idle-card__label">Simplified card</span>
                    <div className="settings-idle-card__checks">
                        {SIMPLIFIED_OPTIONS.map(({ key, label }) => (
                            <CardCheckbox
                                key={key}
                                option={key}
                                label={label}
                                disabled={cardDisabled}
                            />
                        ))}
                    </div>
                </div>
            </div>

            <IdlePreview />

            <div className="settings-idle-card__columns">
                <div className="settings-idle-card__group">
                    <span className="settings-idle-card__label">Visualizer</span>
                    <label className="settings-check">
                        <input
                            type="checkbox"
                            checked={visualizer.enabled}
                            disabled={disabled}
                            onChange={event =>
                                setIdleVisualizerOption({ enabled: event.target.checked })
                            }
                        />
                        Show the visualizer (CPU intensive)
                    </label>
                    <div className={dim(!visualizer.enabled, "settings-idle-card__group")}>
                        <Segmented
                            label="Visualizer size"
                            options={SIZE_OPTIONS}
                            value={visualizer.size}
                            disabled={disabled || !visualizer.enabled}
                            onChange={size => setIdleVisualizerOption({ size })}
                        />
                        <span className="settings-idle-card__note">
                            {visualizer.size === "small"
                                ? "The card moves above the visualizer (inside the ring for Radial)."
                                : "The visualizer fills the page and the card is hidden."}
                        </span>
                    </div>
                </div>

                <div className={dim(largeVisualizer, "settings-idle-card__group")}>
                    <span className="settings-idle-card__label">Card</span>
                    <CardCheckbox
                        option="hideCard"
                        label="Hide the Now Playing card"
                        disabled={disabled || largeVisualizer}
                    />
                </div>
            </div>
        </div>
    );
}

/** Parses the textbox; null unless it's a whole number of seconds in range. */
function parseSeconds(text: string): number | null {
    const value = Number(text.trim());

    if (!Number.isInteger(value)) return null;
    if (value < IDLE_HIDE_MIN_SECONDS || value > IDLE_HIDE_MAX_SECONDS) return null;

    return value;
}

export function IdleModeSection() {
    const enabled = useIdleSettingStore(state => state.idleHideEnabled);
    const seconds = useIdleSettingStore(state => state.idleHideSeconds);

    // What's typed in the box; null while it shows the saved value. Lets the
    // user type freely and only commits a valid number on Enter or blur.
    const [draft, setDraft] = useState<string | null>(null);

    const commitDraft = () => {
        if (draft === null) return;

        const value = parseSeconds(draft);
        if (value !== null) setIdleHideSeconds(value);
        setDraft(null);
    };

    return (
        <section className="settings-card" id={settingsSectionDomId("player")}>
            <h2 className="settings-card__title">Player</h2>

            <label className="settings-check">
                <input
                    type="checkbox"
                    checked={enabled}
                    onChange={event => setIdleHideEnabled(event.target.checked)}
                />
                Hide the sidebar and controls when idle
            </label>

            <p className="settings-card__text settings-card__text--muted">
                While music plays on the Player page, the sidebar and bottom bar slide away once
                the mouse has been still this long. Move the mouse to bring them back.
            </p>

            <div className={enabled ? "settings-idle" : "settings-idle settings-idle--disabled"}>
                <div className="settings-idle__slider">
                    <Slider
                        min={SLIDER_MIN}
                        max={SLIDER_MAX}
                        step={1}
                        marks={SLIDER_MARKS}
                        // Custom values outside the slider's range pin it to the end.
                        value={Math.min(Math.max(seconds, SLIDER_MIN), SLIDER_MAX)}
                        disabled={!enabled}
                        onChange={value => {
                            setDraft(null);
                            setIdleHideSeconds(Number(value));
                        }}
                        ariaLabelForHandle="Idle delay in seconds"
                    />
                </div>

                <label className="settings-idle__field">
                    <input
                        className="text-input settings-idle__input"
                        type="number"
                        inputMode="numeric"
                        min={IDLE_HIDE_MIN_SECONDS}
                        max={IDLE_HIDE_MAX_SECONDS}
                        step={1}
                        value={draft ?? String(seconds)}
                        disabled={!enabled}
                        aria-label="Idle delay in seconds"
                        onChange={event => setDraft(event.target.value)}
                        onBlur={commitDraft}
                        onKeyDown={event => {
                            if (event.key === "Enter") commitDraft();
                            if (event.key === "Escape") setDraft(null);
                        }}
                    />
                    seconds
                </label>
            </div>

            <IdleCardOptions disabled={!enabled} />
        </section>
    );
}
