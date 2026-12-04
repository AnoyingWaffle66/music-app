import { memo, useCallback, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import { useAlbums, type Album } from "../library/browse";
import { Cover } from "../ui/Cover";
import { useFastScroll } from "../ui/FastScroll";
import { matchesWords, searchWords } from "../ui/match-words";
import { SearchField } from "../ui/SearchField";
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
        const words = searchWords(filter);
        if (words.length === 0) return albums;
        return albums.filter(album => matchesWords(`${album.name} ${album.artist}`, words));
    }, [albums, filter]);

    const renderItem = useCallback(({ item }: { item: Album }) => <AlbumTile album={item} size={size} />, [size]);
    const list = useRef<FlatList<Album>>(null);
    const fastScroll = useFastScroll(list);

    return (
        <View style={{ flex: 1 }}>
            <FlatList
                ref={list}
                {...fastScroll.listProps}
                data={shown}
                keyExtractor={album => album.key}
                numColumns={COLUMNS}
                columnWrapperStyle={{ gap: GAP, paddingHorizontal: PADDING }}
                contentContainerStyle={{ gap: 18, paddingBottom: 24 }}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                ListHeaderComponent={
                    <View style={styles.header}>
                        <SearchField value={filter} onChangeText={setFilter} placeholder={`Filter ${albums.length} albums`} />
                    </View>
                }
                ListEmptyComponent={<Text style={styles.empty}>{albums.length === 0 ? "No songs have an album yet." : "No albums match."}</Text>}
                renderItem={renderItem}
                initialNumToRender={6}
                windowSize={7}
            />
            {fastScroll.overlay}
        </View>
    );
}

const AlbumTile = memo(function AlbumTile({ album, size }: { album: Album; size: number }) {
    return (
        <Pressable
            onPress={() => router.push({ pathname: "/album/[key]", params: { key: album.key } })}
            style={({ pressed }) => [{ width: size }, pressed && { opacity: 0.6 }]}
        >
            <Cover trackId={album.tracks[0]?.id} size={size} />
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
    name: { color: colors.text, fontSize: 14, fontWeight: "600", marginTop: 8 },
    artist: { color: colors.muted, fontSize: 13, marginTop: 2 },
    empty: { color: colors.muted, textAlign: "center", marginTop: 32, paddingHorizontal: 32 },
});
