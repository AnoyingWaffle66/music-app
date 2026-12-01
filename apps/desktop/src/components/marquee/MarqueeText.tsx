import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import "./MarqueeText.css";

/** Scroll speed while looping, in pixels per second. */
const SPEED_PX_PER_SECOND = 40;
/** Share of each loop spent paused at the start, so the beginning is readable. */
const HOLD_FRACTION = 0.2;
/** Space between the end of the text and its repeat; matches .marquee__gap. */
const GAP_PX = 48;

interface MarqueeTextProps {
    /** Plain-text version of the content, for screen readers and the tooltip. */
    label: string;
    children: ReactNode;
    className?: string;
}

/**
 * A single line of text, centered while it fits. When it doesn't, it starts
 * flush left and scrolls in a seamless loop.
 */
export function MarqueeText({ label, children, className = "" }: MarqueeTextProps) {
    const viewportRef = useRef<HTMLDivElement>(null);
    const itemRef = useRef<HTMLSpanElement>(null);
    // Natural width of one copy of the text, and whether it's too wide to fit.
    const [textWidth, setTextWidth] = useState(0);
    const [scrolling, setScrolling] = useState(false);

    useLayoutEffect(() => {
        const viewport = viewportRef.current;
        const item = itemRef.current;
        if (!viewport || !item) return;

        // Only the first copy is measured, so adding the repeat while
        // scrolling can't change the result. Layout sizes ignore transforms,
        // so this also works inside the scaled-down settings preview.
        const measure = () => {
            const width = item.offsetWidth;
            setTextWidth(width);
            setScrolling(width > viewport.clientWidth + 1);
        };

        measure();

        const observer = new ResizeObserver(measure);
        observer.observe(viewport);
        observer.observe(item);

        return () => observer.disconnect();
    }, [label]);

    const distance = textWidth + GAP_PX;

    const trackStyle = scrolling
        ? ({
              "--marquee-distance": `${distance}px`,
              "--marquee-duration": `${distance / SPEED_PX_PER_SECOND / (1 - HOLD_FRACTION)}s`,
          } as CSSProperties)
        : undefined;

    return (
        <div
            ref={viewportRef}
            className={`marquee ${scrolling ? "marquee--scrolling" : ""} ${className}`.trim()}
            // Lets CSS size the container from the text without the text
            // itself pushing its parent wider (see .marquee).
            style={{ "--marquee-text-width": `${textWidth}px` } as CSSProperties}
            title={label}
        >
            {/* Keyed by the text so a new song restarts the loop from the start. */}
            <div key={label} className="marquee__track" style={trackStyle}>
                <span ref={itemRef} className="marquee__item" aria-label={label}>
                    {children}
                </span>

                {scrolling && (
                    <>
                        <span className="marquee__gap" aria-hidden="true" />
                        <span className="marquee__item" aria-hidden="true">
                            {children}
                        </span>
                    </>
                )}
            </div>
        </div>
    );
}
