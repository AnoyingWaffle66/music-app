import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { colors } from "./theme";

export function Button({
    title,
    onPress,
    kind = "primary",
    busy = false,
    busyTitle,
    disabled = false,
    style,
}: {
    title: string;
    onPress: () => void;
    kind?: "primary" | "secondary" | "danger";
    busy?: boolean;
    /** Shown beside the spinner while busy; without it the spinner shows alone. */
    busyTitle?: string;
    disabled?: boolean;
    style?: StyleProp<ViewStyle>;
}) {
    const off = disabled || busy;
    return (
        <Pressable
            onPress={onPress}
            disabled={off}
            style={({ pressed }) => [styles.base, styles[kind], (pressed || off) && { opacity: 0.6 }, style]}
        >
            {busy && busyTitle ? (
                <View style={styles.busyRow}>
                    <ActivityIndicator color={colors.text} />
                    <Text style={styles.label}>{busyTitle}</Text>
                </View>
            ) : busy ? (
                <ActivityIndicator color={colors.text} />
            ) : (
                <Text style={styles.label}>{title}</Text>
            )}
        </Pressable>
    );
}

const styles = StyleSheet.create({
    base: {
        paddingVertical: 12,
        paddingHorizontal: 18,
        borderRadius: 24,
        alignItems: "center",
        justifyContent: "center",
        minHeight: 46,
    },
    primary: { backgroundColor: colors.accentFill },
    secondary: { backgroundColor: colors.raised },
    danger: {
        backgroundColor: "transparent",
        borderWidth: 1,
        borderColor: colors.danger,
    },
    busyRow: { flexDirection: "row", alignItems: "center", gap: 10 },
    label: { color: colors.text, fontSize: 15, fontWeight: "600" },
});
