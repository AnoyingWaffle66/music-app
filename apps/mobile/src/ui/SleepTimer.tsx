import { useEffect, useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { player, type SleepTimer } from "../playback/controller";
import { usePlayerSelector } from "../playback/use-player";
import { colors } from "./theme";

const MINUTES = [5, 15, 30, 45, 60, 90];

/** Minutes and seconds left, ticking once a second while shown. */
function useRemaining(timer: SleepTimer): string | null {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (timer.kind !== "at") return;
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
    }, [timer]);
    if (timer.kind !== "at") return null;
    const left = Math.max(0, Math.ceil((timer.endsAt - now) / 1000));
    const minutes = Math.floor(left / 60);
    return `${minutes}:${String(left % 60).padStart(2, "0")}`;
}

/** The player's moon button: shows what's set, and opens the choices. */
export function SleepTimerButton() {
    const timer = usePlayerSelector(snapshot => snapshot.sleep);
    const remaining = useRemaining(timer);
    const [open, setOpen] = useState(false);
    const on = timer.kind !== "off";

    return (
        <>
            <Pressable onPress={() => setOpen(true)} hitSlop={14} style={styles.button} accessibilityLabel="Sleep timer">
                <MaterialIcons name="bedtime" size={24} color={on ? colors.accent : colors.muted} />
                {on && <Text style={styles.badge}>{remaining ?? "End of song"}</Text>}
            </Pressable>
            <SleepSheet open={open} timer={timer} onClose={() => setOpen(false)} />
        </>
    );
}

function SleepSheet({ open, timer, onClose }: { open: boolean; timer: SleepTimer; onClose: () => void }) {
    const insets = useSafeAreaInsets();
    const choose = (next: SleepTimer) => {
        player.setSleep(next);
        onClose();
    };

    return (
        <Modal visible={open} transparent animationType="slide" onRequestClose={onClose}>
            <Pressable style={styles.backdrop} onPress={onClose} />
            <View style={[styles.sheet, { paddingBottom: insets.bottom + 12 }]}>
                <Text style={styles.heading}>Pause playback</Text>
                {MINUTES.map(minutes => (
                    <Option
                        key={minutes}
                        label={minutes < 60 ? `In ${minutes} minutes` : minutes === 60 ? "In 1 hour" : `In ${minutes / 60} hours`}
                        onPress={() => choose({ kind: "at", endsAt: Date.now() + minutes * 60_000 })}
                    />
                ))}
                <Option label="At the end of this song" selected={timer.kind === "endOfSong"} onPress={() => choose({ kind: "endOfSong" })} />
                {timer.kind !== "off" && <Option label="Turn off the timer" danger onPress={() => choose({ kind: "off" })} />}
            </View>
        </Modal>
    );
}

function Option({ label, onPress, selected, danger }: { label: string; onPress: () => void; selected?: boolean; danger?: boolean }) {
    return (
        <Pressable onPress={onPress} style={({ pressed }) => [styles.option, pressed && { backgroundColor: colors.raised }]}>
            <Text style={[styles.optionLabel, selected && { color: colors.accent }, danger && { color: colors.danger }]}>{label}</Text>
            {selected && <MaterialIcons name="check" size={20} color={colors.accent} />}
        </Pressable>
    );
}

const styles = StyleSheet.create({
    button: { flexDirection: "row", alignItems: "center", gap: 6, padding: 4 },
    badge: { color: colors.accent, fontSize: 13, fontVariant: ["tabular-nums"] },
    backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" },
    sheet: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        paddingTop: 8,
    },
    heading: { color: colors.muted, fontSize: 13, fontWeight: "700", textTransform: "uppercase", padding: 16 },
    option: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 20,
        paddingVertical: 14,
    },
    optionLabel: { color: colors.text, fontSize: 15 },
});
