import { useState, useEffect } from "react";
import "./CoverArt.css";

interface CoverArtProps {
    src?: string;
    alt?: string;
    className?: string;
    width?: number;
    height?: number;
}

export function CoverArt({
    src,
    alt = "Cover art",
    className = "",
    width = 76,
    height = 76,
}: CoverArtProps) {
    const [showPlaceholder, setShowPlaceholder] = useState(!src);

    // Reset the placeholder state whenever the source changes so that a new
    // track's cover art gets a chance to load instead of sticking with the
    // placeholder from a previous track.
    useEffect(() => {
        setShowPlaceholder(!src);
    }, [src]);

    return (
        <div
            className={`cover-art ${className}`.trim()}
            style={{ width, height }}
        >
            {src && !showPlaceholder ? (
                <img
                    className="cover-art__image"
                    src={src}
                    alt={alt}
                    onError={() => setShowPlaceholder(true)}
                    width={width}
                    height={height}
                    loading="lazy"
                />
            ) : (
                <div className="cover-art__placeholder">
                    <svg viewBox="0 0 100 100">
                        <defs>
                            <linearGradient
                                id="artGradient"
                                x1="0"
                                y1="0"
                                x2="1"
                                y2="1"
                            >
                                <stop offset="0%" stopColor="#253d83" />
                                <stop offset="100%" stopColor="#111b3e" />
                            </linearGradient>
                        </defs>

                        <rect
                            width="100"
                            height="100"
                            rx="12"
                            fill="url(#artGradient)"
                        />

                        {Array.from({ length: 9 }).map((_, i) => (
                            <rect
                                key={i}
                                x={22 + i * 7}
                                y={25 + (i % 3) * 3}
                                width="4"
                                height={50 - (i % 3) * 6}
                                fill="#38bdf8"
                                opacity="0.65"
                            />
                        ))}
                    </svg>
                </div>
            )}
        </div>
    );
}
