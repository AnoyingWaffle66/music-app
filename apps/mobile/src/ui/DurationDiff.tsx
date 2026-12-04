import { StyleSheet, Text } from "react-native";
import { formatTime } from "./format";
import { colors } from "./theme";

/** How far a candidate's length is from the song's, e.g. "+12s", as on the desktop. */
export function DurationDiff({ expected, actual }: { expected: number | null; actual: number | null }) {
    if (expected === null || actual === null) return null;
    const diff = Math.round(actual - expected);
    const size = Math.abs(diff);
    const color = size <= 3 ? colors.good : size <= 10 ? colors.warning : colors.danger;
    const label = size === 0 ? "exact" : `${diff > 0 ? "+" : "−"}${size < 60 ? `${size}s` : formatTime(size)}`;
    return <Text style={[styles.diff, { color }]}>{label}</Text>;
}

const styles = StyleSheet.create({
    diff: { fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
