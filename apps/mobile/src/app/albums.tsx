import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import { useAlbums, type Album } from "../library/browse";
import { Cover } from "../ui/Cover";
import { colors } from "../ui/theme";

const PADDING = 16;
const GAP = 14;
const COLUMNS = 2;

/** Every album in the library, as a grid of covers. */
export default function AlbumsScreen() {
    const albums = useAlbums();
    const [filter, setFilter] = useState("");
    const { width } = useWindowDimensions();
    const size = Math.floor((width - PADDING * 2 - GAP * (COLUMNS - 1)) / COLUMNS);

    const shown = useMemo(() => {
        const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length === 0) return albums;
        return albums.filter(album => {
            const text = `${album.name} ${album.artist}`.toLowerCase();
            return words.every(word => text.includes(word));
        });
    }, [albums, filter]);

    const renderItem = useCallback(({ item }: { item: Album }) => <AlbumTile album={item} size={size} />, [size]);

    return (
        <FlatList
            data={shown}
            keyExtractor={album => album.key}
            numColumns={COLUMNS}
            columnWrapperStyle={{ gap: GAP, paddingHorizontal: PADDING }}
            contentContainerStyle={{ gap: 18, paddingBottom: 24 }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            ListHeaderComponent={
                <View style={styles.header}>
                    <TextInput
                        value={filter}
                        onChangeText={setFilter}
                        placeholder={`Filter ${albums.length} albums`}
                        placeholderTextColor={colors.faint}
                        style={styles.filter}
                        autoCorrect={false}
                    />
                </View>
            }
            ListEmptyComponent={<Text style={styles.empty}>{albums.length === 0 ? "No songs have an album yet." : "No albums match."}</Text>}
            renderItem={renderItem}
            initialNumToRender={6}
            windowSize={7}
        />
    );
}

const AlbumTile = memo(function AlbumTile({ album, size }: { album: Album; size: number }) {
    return (
        <Pressable
            onPress={() => router.push({ pathname: "/album/[key]", params: { key: album.key } })}
            style={({ pressed }) => [{ width: size }, pressed && { opacity: 0.6 }]}
        >
            <Cover albumArt={album.albumArt} trackId={album.tracks[0]?.id} size={size} />
            <Text style={styles.name} numberOfLines={1}>
                {album.name}
            </Text>
            <Text style={styles.artist} numberOfLines={1}>
                {album.artist}
            </Text>
        </Pressable>
    );
});

const styles = StyleSheet.create({
    header: { padding: PADDING, paddingBottom: 0 },
    filter: {
        backgroundColor: colors.surface,
        color: colors.text,
        borderRadius: 10,
        paddingHorizontal: 14,
        paddingVertical: 10,
        fontSize: 15,
    },
    name: { color: colors.text, fontSize: 14, fontWeight: "600", marginTop: 8 },
    artist: { color: colors.muted, fontSize: 13, marginTop: 2 },
    empty: { color: colors.muted, textAlign: "center", marginTop: 32, paddingHorizontal: 32 },
});
