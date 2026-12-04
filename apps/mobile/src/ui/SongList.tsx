import { useCallback, useRef } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import type { PlaybackSource, Track } from "@music/shared-types";
import { useOffline } from "../offline/downloads";
import { player } from "../playback/controller";
import { usePlayerSelector } from "../playback/use-player";
import { Button } from "./Button";
import { useFastScroll } from "./FastScroll";
import { songCount } from "./format";
import { colors } from "./theme";
import { ListTrackRow, TRACK_ROW_HEIGHT } from "./TrackRow";
import { useLatestCallback } from "./use-latest-callback";
import { useCanPlay } from "./useCanPlay";

/** Songs with Play and Shuffle above them, under `header` (an album's or artist's page). */
export function SongList({ tracks, source, header }: { tracks: Track[]; source: PlaybackSource; header?: React.ReactNode }) {
    const currentId = usePlayerSelector(snapshot => snapshot.track?.id);
    const kept = useOffline(state => state.kept);
    const canPlay = useCanPlay();
    const list = useRef<FlatList<Track>>(null);
    const fastScroll = useFastScroll(list);

    const playFrom = (track: Track | null, shuffled = false) => {
        const playable = tracks.filter(t => canPlay(t.id));
        if (playable.length === 0) return;
        if (shuffled) void player.playShuffled(source, playable);
        else void player.playSource(source, playable, track ? Math.max(0, playable.indexOf(track)) : 0);
    };

    const playRow = useLatestCallback((index: number) => playFrom(tracks[index] ?? null));
    const renderItem = useCallback(
        ({ item, index }: { item: Track; index: number }) => (
            <ListTrackRow
                track={item}
                index={index}
                current={item.id === currentId}
                downloaded={kept.has(item.id)}
                dimmed={!canPlay(item.id)}
                onPressIndex={playRow}
            />
        ),
        [currentId, kept, canPlay, playRow],
    );

    return (
        <View style={{ flex: 1 }}>
            <FlatList
                ref={list}
                {...fastScroll.listProps}
                data={tracks}
                keyExtractor={track => track.id}
                ListHeaderComponent={
                    <View>
                        {header}
                        <View style={styles.header}>
                            <Text style={styles.count}>{songCount(tracks.length)}</Text>
                            <View style={styles.actions}>
                                <Button title="Shuffle" kind="secondary" disabled={tracks.length === 0} onPress={() => playFrom(null, true)} style={{ flex: 1 }} />
                                <Button title="Play" disabled={tracks.length === 0} onPress={() => playFrom(null)} style={{ flex: 1 }} />
                            </View>
                        </View>
                    </View>
                }
                renderItem={renderItem}
                initialNumToRender={Math.ceil(900 / TRACK_ROW_HEIGHT)}
            />
            {fastScroll.overlay}
        </View>
    );
}

const styles = StyleSheet.create({
    header: { padding: 16, gap: 12 },
    count: { color: colors.muted, fontSize: 13 },
    actions: { flexDirection: "row", gap: 10 },
});
