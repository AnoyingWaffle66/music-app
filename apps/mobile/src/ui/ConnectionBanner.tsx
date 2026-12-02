import { Pressable, StyleSheet, Text } from "react-native";
import { connectServer, useSession } from "../server/session";
import { colors } from "./theme";

/** Shown while the server can't be reached; tap to try again. */
export function ConnectionBanner() {
    const status = useSession(state => state.status);
    if (status.kind === "online" || status.kind === "none") return null;

    const text = status.kind === "connecting" ? status.step : `Offline — ${status.message} Tap to retry.`;
    return (
        <Pressable onPress={() => void connectServer()} style={styles.banner}>
            <Text style={styles.text} numberOfLines={3}>
                {text}
            </Text>
        </Pressable>
    );
}

const styles = StyleSheet.create({
    banner: {
        backgroundColor: colors.surface,
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.border,
    },
    text: { color: colors.muted, fontSize: 12 },
});
