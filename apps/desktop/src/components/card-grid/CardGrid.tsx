import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import "./CardGrid.css";

interface CardGridProps<T> {
    items: T[];
    getKey: (item: T) => string;
    renderCard: (item: T) => ReactNode;
    emptyMessage: string;
}

// Matches the playlist grid: cards at least this wide, this far apart.
const MIN_CARD_WIDTH = 176;
const GAP = 16;
// Title and subtitle under the square cover, plus the card's padding.
const CARD_TEXT_HEIGHT = 74;
const OVERSCAN = 3;

/**
 * A grid of cards that only renders the rows in view, for lists that can
 * run into the thousands (albums, artists). Scrolls on its own.
 */
export function CardGrid<T>({ items, getKey, renderCard, emptyMessage }: CardGridProps<T>) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(0);

    useLayoutEffect(() => {
        const element = scrollRef.current;
        if (!element) return;

        const observer = new ResizeObserver(() => setWidth(element.clientWidth));
        observer.observe(element);
        setWidth(element.clientWidth);
        return () => observer.disconnect();
    }, []);

    const columns = Math.max(1, Math.floor((width + GAP) / (MIN_CARD_WIDTH + GAP)));
    const cardWidth = width > 0 ? (width - GAP * (columns - 1)) / columns : MIN_CARD_WIDTH;
    const rowCount = Math.ceil(items.length / columns);

    const virtualizer = useVirtualizer({
        count: rowCount,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => cardWidth + CARD_TEXT_HEIGHT,
        gap: GAP,
        overscan: OVERSCAN,
    });

    // Rows change height with the window; measure them again.
    useLayoutEffect(() => virtualizer.measure(), [virtualizer, columns, cardWidth]);

    return (
        <div ref={scrollRef} className="card-grid">
            {items.length === 0 ? (
                <div className="card-grid__empty">{emptyMessage}</div>
            ) : (
                <div className="card-grid__viewport" style={{ height: virtualizer.getTotalSize() }}>
                    {virtualizer.getVirtualItems().map(row => (
                        <div
                            key={row.key}
                            ref={virtualizer.measureElement}
                            data-index={row.index}
                            className="card-grid__row"
                            style={{
                                transform: `translateY(${row.start}px)`,
                                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                                gap: GAP,
                            }}
                        >
                            {items.slice(row.index * columns, (row.index + 1) * columns).map(item => (
                                <div key={getKey(item)}>{renderCard(item)}</div>
                            ))}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
