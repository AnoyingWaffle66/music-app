import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { scanProgressDisplay, type ScanProgress } from "@music/shared-types";
import { useLibraryScanProgress } from "../library/folder";
import { useSession } from "../server/session";
import { colors } from "./theme";

function Bar({ label, percent }: { label: string; percent: number }) {
    return (
        <View
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel={label}
            accessibilityValue={{ min: 0, max: 100, now: percent }}
            style={styles.track}
        >
            <View style={[styles.fill, { width: `${percent}%` }]} />
        </View>
    );
}

function ScanBars({ label, progress }: { label: string; progress: ScanProgress }) {
    const display = scanProgressDisplay(progress);
    return (
        <View style={styles.group}>
            <View style={styles.detail}>
                <Text style={styles.label}>{label}</Text>
                <Text style={styles.label}>{display.overall}%</Text>
            </View>
            <Bar label={label} percent={display.overall} />
            <View style={styles.detail}>
                <View style={styles.phase}>
                    {display.phase === null && <ActivityIndicator size="small" color={colors.muted} />}
                    <Text style={styles.label}>{display.label}</Text>
                </View>
                <Text style={styles.label}>{display.count}</Text>
            </View>
            {display.phase !== null && <Bar label={display.label} percent={display.phase} />}
        </View>
    );
}

export function LibraryScanBars() {
    const local = useLibraryScanProgress(state => state.local);
    const server = useLibraryScanProgress(state => state.server);
    const online = useSession(state => state.status.kind === "online");
    if (!local && !(online && server)) return null;

    return (
        <View style={styles.list}>
            {local && <ScanBars label="Scanning this device" progress={local} />}
            {online && server && <ScanBars label="Scanning the server" progress={server} />}
        </View>
    );
}

const styles = StyleSheet.create({
    list: { gap: 12 },
    group: { gap: 5 },
    detail: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
    phase: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
    label: { color: colors.muted, fontSize: 13, flexShrink: 1 },
    track: { height: 5, borderRadius: 3, overflow: "hidden", backgroundColor: colors.raised },
    fill: { height: "100%", backgroundColor: colors.accent },
});
