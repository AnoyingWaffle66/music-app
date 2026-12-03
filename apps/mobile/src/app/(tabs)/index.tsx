import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, Text, TextInput, View } from "react-native";
import type { Track } from "@music/shared-types";
import { refreshLibrary, useLibrary } from "../../library/library-store";
import { useOffline } from "../../offline/downloads";
import { player } from "../../playback/controller";
import { usePlayerSelector } from "../../playback/use-player";
import { Button } from "../../ui/Button";
import { songCount } from "../../ui/format";
import { colors } from "../../ui/theme";
import { ListTrackRow, TRACK_ROW_HEIGHT } from "../../ui/TrackRow";
import { useLatestCallback } from "../../ui/use-latest-callback";
import { useCanPlay } from "../../ui/useCanPlay";

function matches(track: Track, words: string[]): boolean {
    const text = `${track.title} ${track.artist ?? ""} ${track.album ?? ""}`.toLowerCase();
    return words.every(word => text.includes(word));
}

export default function SongsScreen() {
    const { tracks, status, error } = useLibrary();
    const kept = useOffline(state => state.kept);
    const currentId = usePlayerSelector(snapshot => snapshot.track?.id);
    const canPlay = useCanPlay();
    const [query, setQuery] = useState("");
    const [refreshing, setRefreshing] = useState(false);

    const shown = useMemo(() => {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        return words.length === 0 ? tracks : tracks.filter(track => matches(track, words));
    }, [tracks, query]);

    const source = {
        kind: query ? ("search" as const) : ("library" as const),
        name: query ? `“${query}”` : "All Songs",
    };

    const playAt = useLatestCallback((index: number) => void player.playSource(source, shown, index));
    const renderItem = useCallback(
        ({ item, index }: { item: Track; index: number }) => (
            <ListTrackRow
                track={item}
                index={index}
                current={item.id === currentId}
                downloaded={kept.has(item.id)}
                dimmed={!canPlay(item.id)}
                onPressIndex={playAt}
            />
        ),
        [currentId, kept, canPlay, playAt],
    );

    if (status === "loading" || (status === "idle" && tracks.length === 0)) {
        return <ActivityIndicator style={{ marginTop: 48 }} color={colors.muted} />;
    }

    return (
        <FlatList
            data={shown}
            keyExtractor={track => track.id}
            getItemLayout={(_, index) => ({
                length: TRACK_ROW_HEIGHT,
                offset: TRACK_ROW_HEIGHT * index,
                index,
            })}
            keyboardShouldPersistTaps="handled"
            refreshControl={
                <RefreshControl
                    refreshing={refreshing}
                    tintColor={colors.muted}
                    onRefresh={async () => {
                        setRefreshing(true);
                        await refreshLibrary();
                        setRefreshing(false);
                    }}
                />
            }
            ListHeaderComponent={
                <View style={styles.header}>
                    <TextInput
                        value={query}
                        onChangeText={setQuery}
                        placeholder="Search songs, artists, albums"
                        placeholderTextColor={colors.faint}
                        style={styles.search}
                        autoCorrect={false}
                        clearButtonMode="while-editing"
                    />
                    <View style={styles.actions}>
                        <Text style={styles.count}>{songCount(shown.length)}</Text>
                        <Button
                            title="Shuffle"
                            kind="secondary"
                            disabled={shown.length === 0}
                            onPress={() => void player.playShuffled(source, shown)}
                        />
                        <Button title="Play" disabled={shown.length === 0} onPress={() => void player.playSource(source, shown, 0)} />
                    </View>
                    {status === "error" && <Text style={styles.error}>{error}</Text>}
                </View>
            }
            ListEmptyComponent={
                <Text style={styles.empty}>
                    {query ? "No songs match." : "No songs on the server yet. Add music from the desktop app."}
                </Text>
            }
            renderItem={renderItem}
        />
    );
}

const styles = StyleSheet.create({
    header: { padding: 16, gap: 12 },
    search: {
        backgroundColor: colors.surface,
        color: colors.text,
        borderRadius: 10,
        paddingHorizontal: 14,
        paddingVertical: 10,
        fontSize: 15,
    },
    actions: { flexDirection: "row", alignItems: "center", gap: 10 },
    count: { flex: 1, color: colors.muted, fontSize: 13 },
    error: { color: colors.danger, fontSize: 13 },
    empty: {
        color: colors.muted,
        textAlign: "center",
        marginTop: 32,
        paddingHorizontal: 32,
    },
});
