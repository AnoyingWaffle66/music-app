import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
import { useArtists, type Artist } from "../library/browse";
import { Cover } from "../ui/Cover";
import { songCount } from "../ui/format";
import { colors } from "../ui/theme";

const ROW_HEIGHT = 72;

/** Every artist in the library. */
export default function ArtistsScreen() {
    const artists = useArtists();
    const [filter, setFilter] = useState("");

    const shown = useMemo(() => {
        const text = filter.trim().toLowerCase();
        return text ? artists.filter(artist => artist.name.toLowerCase().includes(text)) : artists;
    }, [artists, filter]);

    const renderItem = useCallback(({ item }: { item: Artist }) => <ArtistRow artist={item} />, []);

    return (
        <FlatList
            data={shown}
            keyExtractor={artist => artist.key}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            ListHeaderComponent={
                <View style={styles.header}>
                    <TextInput
                        value={filter}
                        onChangeText={setFilter}
                        placeholder={`Filter ${artists.length} artists`}
                        placeholderTextColor={colors.faint}
                        style={styles.filter}
                        autoCorrect={false}
                    />
                </View>
            }
            ListEmptyComponent={<Text style={styles.empty}>{artists.length === 0 ? "No songs have an artist yet." : "No artists match."}</Text>}
            renderItem={renderItem}
        />
    );
}

const ArtistRow = memo(function ArtistRow({ artist }: { artist: Artist }) {
    return (
        <Pressable
            onPress={() => router.push({ pathname: "/artist/[key]", params: { key: artist.key } })}
            style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
        >
            <Cover albumArt={artist.artwork} trackId={artist.tracks[0]?.id} size={52} style={{ borderRadius: 26 }} />
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.name} numberOfLines={1}>
                    {artist.name}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                    {songCount(artist.tracks.length)}
                    {artist.albums > 0 ? ` · ${artist.albums === 1 ? "1 album" : `${artist.albums} albums`}` : ""}
                </Text>
            </View>
        </Pressable>
    );
});

const styles = StyleSheet.create({
    header: { padding: 16, paddingBottom: 8 },
    filter: {
        backgroundColor: colors.surface,
        color: colors.text,
        borderRadius: 10,
        paddingHorizontal: 14,
        paddingVertical: 10,
        fontSize: 15,
    },
    row: { height: ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: 16 },
    name: { color: colors.text, fontSize: 15, fontWeight: "500" },
    meta: { color: colors.muted, fontSize: 13, marginTop: 2 },
    empty: { color: colors.muted, textAlign: "center", marginTop: 32, paddingHorizontal: 32 },
});
