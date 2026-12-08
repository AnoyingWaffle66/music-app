import { useCallback, useState } from "react";
import { ActivityIndicator, FlatList, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { OnlineSource, OnlineTrack } from "@music/shared-types";
import { useLibrary } from "../library/library-store";
import { chooseImportMatch, coreTitle, type ImportItem } from "../spotify/import-store";
import { formatTime } from "../ui/format";
import { SearchField } from "../ui/SearchField";
import { colors } from "../ui/theme";
import { findInLibrary } from "./library-match";
import { ONLINE_ROW_HEIGHT, OnlineRow } from "./OnlineRow";
import { MIN_QUERY_LENGTH, useOnlineSearch } from "./online-search";
import { SourceStatus, SourceToggle } from "./SourceToggle";
import { stopPreview } from "./preview";

const MAX_RESULTS = 25;

/**
 * For an imported Spotify song that wasn't matched automatically: search
 * online (Deezer, else MusicBrainz) and pick the right recording, previewing
 * first. It's then downloaded and placed in the imported playlists.
 */
export function MatchSheet({ item, onClose }: { item: ImportItem | null; onClose: () => void }) {
    const insets = useSafeAreaInsets();
    const close = () => {
        stopPreview();
        onClose();
    };

    return (
        <Modal visible={item !== null} transparent animationType="slide" onRequestClose={close}>
            <Pressable style={styles.backdrop} onPress={close} />
            {item && (
                <View style={[styles.sheet, { paddingBottom: insets.bottom + 8 }]}>
                    {/* Keyed: a new song starts from its own search. */}
                    <MatchSearch key={item.spotify.spotifyId} item={item} onDone={close} />
                </View>
            )}
        </Modal>
    );
}

function MatchSearch({ item, onDone }: { item: ImportItem; onDone: () => void }) {
    const { spotify } = item;
    const [query, setQuery] = useState(() => `${spotify.artists[0] ?? ""} ${coreTitle(spotify.title)}`.trim());
    const [source, setSource] = useState<OnlineSource | null>(null);
    const search = useOnlineSearch(query, true, source);
    const tracks = useLibrary(state => state.tracks);
    const expected = spotify.durationMs > 0 ? spotify.durationMs / 1000 : null;

    const pick = useCallback(
        (online: OnlineTrack) => {
            void chooseImportMatch(spotify.spotifyId, online);
            onDone();
        },
        [spotify.spotifyId, onDone],
    );

    const results = search.results.slice(0, MAX_RESULTS);
    let empty = "";
    if (query.trim().length < MIN_QUERY_LENGTH) empty = "Type at least two letters.";
    else if (!search.pending && !search.error) empty = "Nothing found. Try other words.";

    return (
        <>
            <View style={styles.head}>
                <Text style={styles.title} numberOfLines={1}>
                    Find “{spotify.title}”
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                    {[spotify.artists.join(", "), spotify.album, expected !== null ? formatTime(expected) : null].filter(Boolean).join(" · ")}
                </Text>
                <Text style={[styles.subtitle, { marginTop: 6 }]}>
                    Pick the matching song. Tap a cover to hear it first. It’s then downloaded and added to your imported playlists.
                </Text>
                <SearchField value={query} onChangeText={setQuery} placeholder="Search for the song" style={styles.search} />
                <View style={{ marginTop: 10, gap: 8 }}>
                    <SourceToggle source={source} onChange={setSource} search={search} style={{ alignSelf: "flex-start" }} />
                    <SourceStatus source={source} search={search} />
                </View>
            </View>
            {search.pending && results.length === 0 ? (
                <ActivityIndicator style={{ margin: 24 }} color={colors.muted} />
            ) : (
                <FlatList
                    style={{ flexGrow: 0 }}
                    data={results}
                    keyExtractor={track => track.recordingId}
                    keyboardShouldPersistTaps="handled"
                    getItemLayout={(_, index) => ({ length: ONLINE_ROW_HEIGHT, offset: ONLINE_ROW_HEIGHT * index, index })}
                    renderItem={({ item: online }) => (
                        <OnlineRow track={online} inLibrary={findInLibrary(online, tracks)} onPick={pick} expectedSeconds={expected} />
                    )}
                    ListEmptyComponent={
                        search.error ? (
                            <Pressable onPress={search.retry}>
                                <Text style={[styles.empty, { color: colors.danger }]}>{search.error} Tap to try again.</Text>
                            </Pressable>
                        ) : empty ? (
                            <Text style={styles.empty}>{empty}</Text>
                        ) : undefined
                    }
                />
            )}
        </>
    );
}

const styles = StyleSheet.create({
    backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" },
    sheet: {
        maxHeight: "85%",
        backgroundColor: colors.surface,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        paddingTop: 8,
    },
    head: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8 },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    search: { marginTop: 12, backgroundColor: colors.raised },
    empty: { color: colors.muted, textAlign: "center", padding: 24 },
});
