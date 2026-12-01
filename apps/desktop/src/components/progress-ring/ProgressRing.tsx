import "./ProgressRing.css";

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ProgressRing({ value }: { value: number }) {
    return (
        <svg className="progress-ring" viewBox="0 0 18 18" aria-hidden="true">
            <circle className="progress-ring__track" cx="9" cy="9" r={RING_RADIUS} />
            <circle
                className="progress-ring__value"
                cx="9"
                cy="9"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={RING_CIRCUMFERENCE * (1 - value)}
            />
        </svg>
    );
}
