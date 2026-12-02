import { ActivityIndicator, Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from "react-native";
import { colors } from "./theme";

export function Button({
    title,
    onPress,
    kind = "primary",
    busy = false,
    disabled = false,
    style,
}: {
    title: string;
    onPress: () => void;
    kind?: "primary" | "secondary" | "danger";
    busy?: boolean;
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
            {busy ? (
                <ActivityIndicator color={kind === "primary" ? "#000" : colors.text} />
            ) : (
                <Text style={[styles.label, kind === "primary" && { color: "#000" }]}>{title}</Text>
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
    primary: { backgroundColor: colors.accent },
    secondary: { backgroundColor: colors.raised },
    danger: {
        backgroundColor: "transparent",
        borderWidth: 1,
        borderColor: colors.danger,
    },
    label: { color: colors.text, fontSize: 15, fontWeight: "600" },
});
