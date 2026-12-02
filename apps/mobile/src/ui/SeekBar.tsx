import { useState } from "react";
import { StyleSheet, Text, View, type GestureResponderEvent } from "react-native";
import { formatTime } from "./format";
import { colors } from "./theme";

/** Position in the song; drag or tap to seek. */
export function SeekBar({ position, duration, onSeek }: { position: number; duration: number; onSeek: (seconds: number) => void }) {
    const [width, setWidth] = useState(1);
    const [dragging, setDragging] = useState<number | null>(null);

    const fraction = (event: GestureResponderEvent) => Math.min(1, Math.max(0, event.nativeEvent.locationX / width));
    const shown = dragging ?? (duration > 0 ? Math.min(1, position / duration) : 0);

    return (
        <View>
            <View
                style={styles.hit}
                onLayout={event => setWidth(Math.max(1, event.nativeEvent.layout.width))}
                onStartShouldSetResponder={() => true}
                onMoveShouldSetResponder={() => true}
                onResponderTerminationRequest={() => false}
                onResponderGrant={event => setDragging(fraction(event))}
                onResponderMove={event => setDragging(fraction(event))}
                onResponderRelease={event => {
                    const f = fraction(event);
                    setDragging(null);
                    if (duration > 0) onSeek(f * duration);
                }}
                onResponderTerminate={() => setDragging(null)}
            >
                <View style={styles.track} pointerEvents="none">
                    <View style={[styles.fill, { width: `${shown * 100}%` }]} />
                </View>
                <View pointerEvents="none" style={[styles.knob, { left: `${shown * 100}%` }]} />
            </View>
            <View style={styles.times}>
                <Text style={styles.time}>{formatTime(dragging !== null ? dragging * duration : position)}</Text>
                <Text style={styles.time}>{formatTime(duration)}</Text>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    hit: { height: 28, justifyContent: "center" },
    track: {
        height: 4,
        borderRadius: 2,
        backgroundColor: colors.border,
        overflow: "hidden",
    },
    fill: { height: 4, backgroundColor: colors.text },
    knob: {
        position: "absolute",
        width: 14,
        height: 14,
        borderRadius: 7,
        marginLeft: -7,
        backgroundColor: colors.text,
    },
    times: { flexDirection: "row", justifyContent: "space-between" },
    time: { color: colors.muted, fontSize: 12, fontVariant: ["tabular-nums"] },
});
