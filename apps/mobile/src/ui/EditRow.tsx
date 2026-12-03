import { Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import Animated, { FadeOut } from "react-native-reanimated";
import { useReorderableDrag } from "react-native-reorderable-list";
import type { Track } from "@music/shared-types";
import { Cover } from "./Cover";
import { colors } from "./theme";
import { TRACK_ROW_HEIGHT } from "./TrackRow";

/** A song in an edited list: remove it with ➖, move it with the ≡ handle. */
export function EditRow({ track, onRemove }: { track: Track; onRemove: () => void }) {
    const drag = useReorderableDrag();

    return (
        <Animated.View exiting={FadeOut.duration(150)} style={styles.row}>
            <Pressable onPress={onRemove} hitSlop={10}>
                <MaterialIcons name="remove-circle" size={24} color={colors.danger} />
            </Pressable>
            <Cover trackId={track.id} size={42} />
            <View style={styles.text}>
                <Text style={styles.title} numberOfLines={1}>
                    {track.title}
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                    {[track.artist, track.album].filter(Boolean).join(" · ") || "Unknown artist"}
                </Text>
            </View>
            <Pressable onPressIn={drag} hitSlop={12} style={styles.handle}>
                <MaterialIcons name="drag-handle" size={26} color={colors.muted} />
            </Pressable>
        </Animated.View>
    );
}

const styles = StyleSheet.create({
    row: {
        height: TRACK_ROW_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 16,
        gap: 12,
        backgroundColor: colors.background,
    },
    text: { flex: 1, minWidth: 0 },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    handle: { paddingLeft: 6 },
});
