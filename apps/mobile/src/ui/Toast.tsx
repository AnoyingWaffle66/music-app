import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useToast } from "./toast-store";
import { colors } from "./theme";

export function Toast() {
    const message = useToast(state => state.message);
    const insets = useSafeAreaInsets();
    if (!message) return null;

    return (
        <View pointerEvents="none" style={[styles.wrap, { bottom: insets.bottom + 140 }]}>
            <Text style={styles.text}>{message}</Text>
        </View>
    );
}

const styles = StyleSheet.create({
    wrap: {
        position: "absolute",
        left: 24,
        right: 24,
        backgroundColor: colors.raised,
        borderRadius: 10,
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
    },
    text: { color: colors.text, fontSize: 14, textAlign: "center" },
});
