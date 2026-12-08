import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { OnlineSource } from "@music/shared-types";
import { colors } from "../ui/theme";
import type { OnlineSearch } from "./online-search";

const SOURCES: { value: OnlineSource; label: string }[] = [
    { value: "deezer", label: "Deezer" },
    { value: "musicbrainz", label: "MusicBrainz" },
];

interface SourceToggleProps {
    /** The source the user picked; null: Deezer, falling back to MusicBrainz. */
    source: OnlineSource | null;
    onChange: (source: OnlineSource) => void;
    search: OnlineSearch;
    style?: StyleProp<ViewStyle>;
}

/**
 * Switches online search between Deezer and MusicBrainz. Before the user
 * picks one, the source the results came from is shown as picked.
 */
export function SourceToggle({ source, onChange, search, style }: SourceToggleProps) {
    const shown = source ?? search.results[0]?.source ?? null;

    return (
        <View style={[styles.toggle, style]} accessibilityRole="radiogroup" accessibilityLabel="Search on">
            {SOURCES.map(option => {
                const on = shown === option.value;
                return (
                    <Pressable
                        key={option.value}
                        onPress={() => onChange(option.value)}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: on }}
                        style={[styles.option, on && styles.optionOn]}
                    >
                        <Text style={[styles.label, on && styles.labelOn]}>{option.label}</Text>
                    </Pressable>
                );
            })}
        </View>
    );
}

/** Searching, or that Deezer found nothing and the results are MusicBrainz's. */
export function SourceStatus({ source, search }: { source: OnlineSource | null; search: OnlineSearch }) {
    const fellBack = source === null && search.results[0]?.source === "musicbrainz" && !search.pending;
    if (!search.pending && !fellBack) return null;

    return (
        <View style={styles.status}>
            {search.pending && <ActivityIndicator color={colors.muted} />}
            {fellBack && (
                <Text style={styles.note} numberOfLines={1}>
                    Deezer had none: showing MusicBrainz
                </Text>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    toggle: { flexDirection: "row", padding: 2, borderRadius: 16, backgroundColor: colors.surface },
    option: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 14 },
    optionOn: { backgroundColor: colors.raised },
    label: { color: colors.muted, fontSize: 12, fontWeight: "600" },
    labelOn: { color: colors.text },
    status: { flexDirection: "row", alignItems: "center", gap: 10 },
    note: { flexShrink: 1, color: colors.muted, fontSize: 12 },
});
