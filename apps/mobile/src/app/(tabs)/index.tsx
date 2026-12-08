import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Keyboard, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import type { OnlineTrack, Track } from "@music/shared-types";
import { refreshLibrary, rescanFolder, useLibrary } from "../../library/library-store";
import { useOffline } from "../../offline/downloads";
import { findInLibrary } from "../../online/library-match";
import { ONLINE_ROW_HEIGHT, OnlineRow } from "../../online/OnlineRow";
import { MIN_QUERY_LENGTH, useOnlineSearch } from "../../online/online-search";
import { SourceStatus, SourceToggle } from "../../online/SourceToggle";
import { player } from "../../playback/controller";
import { usePlayerSelector } from "../../playback/use-player";
import { useSession } from "../../server/session";
import { useSettings } from "../../settings";
import { pickMusicFolder } from "../../library/folder";
import { Button } from "../../ui/Button";
import { useFastScroll } from "../../ui/FastScroll";
import { searchWords, trackMatches } from "../../ui/match-words";
import { SearchField } from "../../ui/SearchField";
import { songCount } from "../../ui/format";
import { useSearchQuery } from "../../ui/search-query";
import { colors } from "../../ui/theme";
import { ListTrackRow, TRACK_ROW_HEIGHT } from "../../ui/TrackRow";
import { useLatestCallback } from "../../ui/use-latest-callback";
import { useCanPlay } from "../../ui/useCanPlay";

export default function SongsScreen() {
    const { tracks, status, error } = useLibrary();
    const kept = useOffline(state => state.kept);
    const currentId = usePlayerSelector(snapshot => snapshot.track?.id);
    const canPlay = useCanPlay();
    // Online search runs on the phone without a server; with one, through it.
    const hasServer = useSettings(state => state.server !== null);
    const musicFolder = useSettings(state => state.musicFolder);
    const online = useSession(state => !hasServer || state.status.kind === "online");
    const { query, setQuery, scope, setScope } = useSearchQuery();
    const [refreshing, setRefreshing] = useState(false);
    const list = useRef<FlatList<Track>>(null);
    const fastScroll = useFastScroll(list);

    const toTop = useSearchQuery(state => state.toTop);
    useEffect(() => {
        if (toTop === 0) return;
        Keyboard.dismiss();
        list.current?.scrollToOffset({ offset: 0, animated: true });
    }, [toTop]);

    const searchingOnline = scope === "online" && query.trim().length > 0;
    const onlineSource = useSearchQuery(state => state.onlineSource);
    const setOnlineSource = useSearchQuery(state => state.setOnlineSource);
    const search = useOnlineSearch(query, searchingOnline && online, onlineSource);

    const shown = useMemo(() => {
        const words = searchWords(query);
        return words.length === 0 ? tracks : tracks.filter(track => trackMatches(track, words));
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

    const playFound = useLatestCallback((track: Track) =>
        void player.playSource({ kind: "search", name: `“${query}”` }, [track], 0),
    );
    const renderOnline = useCallback(
        ({ item }: { item: OnlineTrack }) => (
            <OnlineRow track={item} inLibrary={findInLibrary(item, tracks)} onPlay={playFound} />
        ),
        [tracks, playFound],
    );

    if (status === "loading" || (status === "idle" && tracks.length === 0)) {
        return <ActivityIndicator style={{ marginTop: 48 }} color={colors.muted} />;
    }

    const header = (
        <View style={styles.header}>
            <SearchField
                value={query}
                onChangeText={setQuery}
                placeholder={scope === "online" ? "Search for songs to download" : "Search songs, artists, albums"}
            />
            <View style={styles.scopes}>
                {(["library", "online"] as const).map(option => (
                    <Pressable
                        key={option}
                        onPress={() => setScope(option)}
                        style={[styles.scope, scope === option && styles.scopeOn]}
                    >
                        <Text style={[styles.scopeLabel, scope === option && styles.scopeLabelOn]}>
                            {option === "library" ? "Library" : "Online"}
                        </Text>
                    </Pressable>
                ))}
                {scope === "online" && (
                    <SourceToggle source={onlineSource} onChange={setOnlineSource} search={search} style={styles.sourceToggle} />
                )}
            </View>
            {scope === "library" ? (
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
            ) : (
                <SourceStatus source={onlineSource} search={search} />
            )}
            {status === "error" && scope === "library" && <Text style={styles.error}>{error}</Text>}
            {scope === "online" && search.error && (
                <Pressable onPress={search.retry}>
                    <Text style={styles.error}>{search.error} Tap to try again.</Text>
                </Pressable>
            )}
        </View>
    );

    if (scope === "online") {
        let empty: string;
        if (!online) empty = "Searching online needs the server. It can't be reached right now.";
        else if (query.trim().length < MIN_QUERY_LENGTH) empty = "Find songs to add to your library. Tap a cover to hear a preview.";
        else if (search.pending) empty = "";
        else empty = search.error ? "" : "Nothing found.";

        return (
            <FlatList
                data={search.results}
                keyExtractor={track => track.recordingId}
                getItemLayout={(_, index) => ({ length: ONLINE_ROW_HEIGHT, offset: ONLINE_ROW_HEIGHT * index, index })}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                ListHeaderComponent={header}
                ListEmptyComponent={empty ? <Text style={styles.empty}>{empty}</Text> : undefined}
                renderItem={renderOnline}
            />
        );
    }

    return (
        <View style={styles.fill}>
            <FlatList
                ref={list}
                {...fastScroll.listProps}
                data={shown}
                keyExtractor={track => track.id}
                getItemLayout={(_, index) => ({
                    length: TRACK_ROW_HEIGHT,
                    offset: TRACK_ROW_HEIGHT * index,
                    index,
                })}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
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
                ListHeaderComponent={header}
                ListEmptyComponent={
                    !query && !hasServer && !musicFolder ? (
                        <View style={styles.welcome}>
                            <Text style={styles.empty}>
                                Choose the folder with your music (usually Music). You can also join the server you set up in the desktop app,
                                in Settings.
                            </Text>
                            <Button
                                title="Choose your music folder"
                                onPress={() =>
                                    void pickMusicFolder().then(path => {
                                        if (path) void rescanFolder();
                                    })
                                }
                            />
                        </View>
                    ) : (
                        <Text style={styles.empty}>
                            {query
                                ? "No songs match. Try Online to find it and download it."
                                : hasServer
                                  ? "No songs on the server yet. Search Online to add some."
                                  : "No songs in your music folder yet. Search Online to add some."}
                        </Text>
                    )
                }
                renderItem={renderItem}
            />
            {fastScroll.overlay}
        </View>
    );
}

const styles = StyleSheet.create({
    fill: { flex: 1 },
    header: { padding: 16, gap: 12 },
    scopes: { flexDirection: "row", alignItems: "center", gap: 8 },
    sourceToggle: { marginLeft: "auto" },
    scope: {
        paddingHorizontal: 14,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: colors.surface,
    },
    scopeOn: { backgroundColor: colors.text },
    scopeLabel: { color: colors.muted, fontSize: 13, fontWeight: "600" },
    scopeLabelOn: { color: colors.background },
    actions: { flexDirection: "row", alignItems: "center", gap: 10 },
    count: { flex: 1, color: colors.muted, fontSize: 13 },
    error: { color: colors.danger, fontSize: 13 },
    welcome: { alignItems: "center", gap: 20, paddingHorizontal: 16 },
    empty: {
        color: colors.muted,
        textAlign: "center",
        marginTop: 32,
        paddingHorizontal: 32,
    },
});
