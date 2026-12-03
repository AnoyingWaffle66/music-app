import { StyleSheet, Text } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSettings } from "../settings";
import { useToast } from "./toast-store";
import { colors } from "./theme";

export function Toast() {
    const message = useToast(state => state.message);
    const id = useToast(state => state.id);
    const position = useSettings(state => state.toastPosition);
    const insets = useSafeAreaInsets();
    if (!message) return null;

    // At the top by default: little up there is tapped, so it covers nothing in use.
    const place = position === "bottom" ? { bottom: 140 } : { top: insets.top + 8 };

    return (
        <Animated.View
            key={id}
            entering={FadeIn.duration(150)}
            exiting={FadeOut.duration(200)}
            pointerEvents="none"
            style={[styles.wrap, place]}
        >
            <Text style={styles.text}>{message}</Text>
        </Animated.View>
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
