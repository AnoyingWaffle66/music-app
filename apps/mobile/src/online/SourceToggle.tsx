import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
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
}

/**
 * Switches online search between Deezer and MusicBrainz. Before the user
 * picks one, the source the results came from is shown as picked.
 */
export function SourceToggle({ source, onChange, search }: SourceToggleProps) {
    const resultsSource = search.results[0]?.source ?? null;
    const shown = source ?? resultsSource;
    const fellBack = source === null && resultsSource === "musicbrainz" && !search.pending;

    return (
        <View style={styles.row}>
            <View style={styles.toggle} accessibilityRole="radiogroup" accessibilityLabel="Search on">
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
            {search.pending && <ActivityIndicator color={colors.muted} />}
            {fellBack && (
                <Text style={styles.note} numberOfLines={1}>
                    Deezer had none
                </Text>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    row: { flexDirection: "row", alignItems: "center", gap: 10 },
    toggle: { flexDirection: "row", padding: 2, borderRadius: 16, backgroundColor: colors.surface },
    option: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 14 },
    optionOn: { backgroundColor: colors.raised },
    label: { color: colors.muted, fontSize: 12, fontWeight: "600" },
    labelOn: { color: colors.text },
    note: { flexShrink: 1, color: colors.muted, fontSize: 12 },
});
