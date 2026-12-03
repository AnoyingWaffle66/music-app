import { memo, useCallback, useDeferredValue, useEffect, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useAnimatedScrollHandler, useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import ReorderableList, {
    useReorderableDrag,
    type ReorderableListDragStartEvent,
    type ReorderableListReorderEvent,
} from "react-native-reorderable-list";
import type { Track } from "@music/shared-types";
import { player } from "../playback/controller";
import { shallowEqual, usePlayerSelector } from "../playback/use-player";
import { colors } from "./theme";
import { TrackRow } from "./TrackRow";

type ReorderablePan = NonNullable<React.ComponentProps<typeof ReorderableList>["panGesture"]>;

type QueueItem =
    | { kind: "header"; key: string; title: string; clear?: boolean }
    | { kind: "now"; key: string; track: Track }
    | { kind: "queued"; key: string; track: Track; entryId: string }
    /** `index`: in the playing order; `offset`: among the upcoming songs. */
    | { kind: "next"; key: string; track: Track; index: number; offset: number };

/** How far (px) the queue must be pulled down before letting go closes it. */
const CLOSE_DISTANCE = 110;

interface Props {
    /** 0: hidden below the player; 1: open. */
    sheet: SharedValue<number>;
    /** The panel's height, which `sheet` scales. */
    height: number;
    topInset: number;
    /**
     * Whether to build the list. It stays unbuilt until the queue is first
     * pulled up: the whole queue is a lot of rows to keep under the player.
     */
    active: boolean;
    onOpen: () => void;
    onClose: () => void;
}

/**
 * The queue over the player: the playing song, songs added with "Add to
 * queue", then the rest of the source (round to its start, with repeat on).
 * Drag the ≡ handles to reorder, or a song of the source up into the queued
 * songs; swipe left to remove, right to queue again. Pull the header down, or the
 * list down while it's at the top, to go back to the player.
 */
export function QueuePanel({ sheet, height, topInset, active, onOpen, onClose }: Props) {
    const headerPan = Gesture.Pan()
        .activeOffsetY([-8, 8])
        .onUpdate(event => {
            sheet.set(Math.min(1, Math.max(0, 1 - Math.max(0, event.translationY) / height)));
        })
        .onEnd(event => {
            const travel = Math.max(0, event.translationY);
            scheduleOnRN(travel > CLOSE_DISTANCE || event.velocityY > 600 ? onClose : onOpen);
        });

    return (
        <View style={[styles.panel, { paddingTop: topInset }]}>
            <GestureDetector gesture={headerPan}>
                <View style={styles.top}>
                    <View style={styles.grip} />
                    <View style={styles.titleRow}>
                        <Text style={styles.title}>Queue</Text>
                        <Pressable onPress={onClose} hitSlop={12}>
                            <MaterialIcons name="keyboard-arrow-down" size={30} color={colors.text} />
                        </Pressable>
                    </View>
                </View>
            </GestureDetector>
            {active && <QueueList sheet={sheet} height={height} onOpen={onOpen} onClose={onClose} />}
        </View>
    );
}

const keyOf = (item: QueueItem) => item.key;
const renderRow = ({ item }: { item: QueueItem }) => <QueueRow item={item} />;
const LIST_CONTENT = { paddingBottom: 24 };

/** The list itself: it re-renders only when the queue changes, not on position ticks. */
function QueueList({ sheet, height, onOpen, onClose }: Pick<Props, "sheet" | "height" | "onOpen" | "onClose">) {
    // Deferred: a change (a shuffle reorders every row) is drawn after the
    // controls that caused it, so the shuffle button flips at once.
    const queueVersion = useDeferredValue(usePlayerSelector(snapshot => snapshot.queueVersion));
    const items = useMemo(() => queueItems(), [queueVersion]); // eslint-disable-line react-hooks/exhaustive-deps

    /**
     * Each section's item indices: a queued song's drag stays within the
     * queued songs; a source song's can also go up into them.
     */
    const sections = useSharedValue<Sections>({ queued: null, next: null, nextHeader: -1 });
    const dragBounds = useSharedValue<Range | null>(null);
    useEffect(() => {
        sections.set({
            queued: rangeOf(items, "queued"),
            next: rangeOf(items, "next"),
            nextHeader: items.findIndex(item => item.key === "h-next"),
        });
    }, [items, sections]);

    const scrollY = useSharedValue(0);
    const reordering = useSharedValue(false);
    /** Pulling the list down to close: where the pull started (-1: not pulling). */
    const pullFrom = useSharedValue(-1);
    const pullVelocity = useSharedValue(0);

    const onScroll = useAnimatedScrollHandler(event => {
        scrollY.set(event.contentOffset.y);
    });

    // The list's own pan (it runs alongside scrolling). Its begin/update/end
    // callbacks belong to the list; change and touches-up are ours.
    const listPan = useMemo(() => {
        /** Letting go: close past the mark or on a downward flick, else back open. */
        const settle = (velocity: number, travel: number) => {
            "worklet";
            scheduleOnRN(travel > CLOSE_DISTANCE || velocity > 600 ? onClose : onOpen);
        };
        return Gesture.Pan()
            // Only up and down: sideways is the rows' swipe to queue or remove.
            .activeOffsetY([-10, 10])
            .onChange(event => {
                if (reordering.get()) return;
                if (pullFrom.get() >= 0) {
                    const travel = Math.max(0, event.translationY - pullFrom.get());
                    sheet.set(Math.min(1, Math.max(0, 1 - travel / height)));
                    pullVelocity.set(event.velocityY);
                } else if (scrollY.get() <= 0 && event.changeY > 0 && event.translationY > 6) {
                    pullFrom.set(event.translationY);
                }
            })
            .onTouchesUp(() => {
                if (pullFrom.get() < 0) return;
                pullFrom.set(-1);
                settle(pullVelocity.get(), (1 - sheet.get()) * height);
            })
            .onTouchesCancelled(() => {
                if (pullFrom.get() < 0) return;
                pullFrom.set(-1);
                settle(pullVelocity.get(), (1 - sheet.get()) * height);
            });
    }, [height, onOpen, onClose, reordering, pullFrom, pullVelocity, scrollY, sheet]);

    // Drops are kept within bounds (see dragBounds), so the move is exactly from → to.
    const onReorder = useCallback(
        ({ from, to }: ReorderableListReorderEvent) => {
            const item = items[from];
            if (item.kind !== "queued" && item.kind !== "next") return;
            const first = items.findIndex(other => other.kind === item.kind);
            if (item.kind === "queued") {
                player.moveQueued(item.entryId, to - first);
                return;
            }
            const nextHeader = items.findIndex(other => other.key === "h-next");
            if (to <= nextHeader) {
                // Up above "Next from": into the queued songs (the first one when there are none).
                const firstQueued = items.findIndex(other => other.kind === "queued");
                player.queueUpcoming(item.index, to - (firstQueued >= 0 ? firstQueued : nextHeader));
            } else {
                player.moveUpcoming(item.offset, to - first);
            }
        },
        [items],
    );

    const onDragStart = useCallback(
        ({ index }: ReorderableListDragStartEvent) => {
            "worklet";
            reordering.set(true);
            const { queued, next, nextHeader } = sections.get();
            const inside = (range: Range | null) => range !== null && index >= range.min && index <= range.max;
            if (inside(queued)) dragBounds.set(queued);
            else if (next !== null && inside(next)) dragBounds.set({ min: queued?.min ?? nextHeader, max: next.max });
            else dragBounds.set({ min: index, max: index });
        },
        [reordering, sections, dragBounds],
    );

    const onDragEnd = useCallback(() => {
        "worklet";
        reordering.set(false);
    }, [reordering]);

    return (
        <ReorderableList
            data={items}
            keyExtractor={keyOf}
            renderItem={renderRow}
            onReorder={onReorder}
            onScroll={onScroll}
            // Typed with gesture handler 3's PanGesture, but the list builds on (and calls) the classic builder.
            panGesture={listPan as unknown as ReorderablePan}
            dragBounds={dragBounds}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            contentContainerStyle={LIST_CONTENT}
        />
    );
}

const QueueRow = memo(function QueueRow({ item }: { item: QueueItem }) {
    switch (item.kind) {
        case "header":
            return (
                <View style={styles.header}>
                    <Text style={styles.headerText}>{item.title}</Text>
                    {item.clear && (
                        <Pressable
                            onPress={() => player.queue.getPriorityEntries().forEach(entry => player.removeQueued(entry.entryId))}
                            hitSlop={8}
                        >
                            <Text style={styles.clear}>Clear</Text>
                        </Pressable>
                    )}
                </View>
            );
        case "now":
            return <TrackRow track={item.track} current onPress={() => player.toggle()} />;
        case "queued":
            return (
                <TrackRow
                    track={item.track}
                    onPress={() => void player.playQueued(item.entryId)}
                    swipe={{ onRemove: () => player.removeQueued(item.entryId) }}
                    trailing={<DragHandle />}
                />
            );
        case "next":
            return (
                <TrackRow
                    track={item.track}
                    onPress={() => void player.select(item.index)}
                    swipe={{ onRemove: () => player.removeUpcoming(item.index) }}
                    trailing={<DragHandle />}
                />
            );
    }
}, (before, after) => shallowEqual(before.item, after.item));

function DragHandle() {
    const drag = useReorderableDrag();
    return (
        <Pressable onPressIn={drag} hitSlop={10} style={styles.handle}>
            <MaterialIcons name="drag-handle" size={24} color={colors.muted} />
        </Pressable>
    );
}

interface Range {
    min: number;
    max: number;
}

interface Sections {
    queued: Range | null;
    next: Range | null;
    /** The "Next from" header's index (-1: none). */
    nextHeader: number;
}

/** The first and last index of a section's songs. */
function rangeOf(items: QueueItem[], kind: "queued" | "next"): Range | null {
    const min = items.findIndex(item => item.kind === kind);
    if (min < 0) return null;
    let max = min;
    while (items[max + 1]?.kind === kind) max++;
    return { min, max };
}

/** The queue as one list: headers between the sections. */
function queueItems(): QueueItem[] {
    const queue = player.queue;
    const items: QueueItem[] = [];
    const current = queue.getCurrentTrack();
    if (current) {
        items.push({ kind: "header", key: "h-now", title: "Now playing" });
        items.push({ kind: "now", key: "now", track: current });
    }

    const queued = queue.getPriorityEntries();
    if (queued.length > 0) {
        items.push({ kind: "header", key: "h-queued", title: "Queued", clear: true });
        for (const entry of queued) items.push({ kind: "queued", key: entry.entryId, track: entry.track, entryId: entry.entryId });
    }

    const tracks = queue.getTracks();
    const upcoming = queue.getUpcomingIndices();
    if (upcoming.length > 0) {
        const source = queue.getSource();
        items.push({ kind: "header", key: "h-next", title: source ? `Next from ${source.name}` : "Next" });
        // Keys follow the song, not its position, so moved rows keep theirs.
        const seen = new Map<string, number>();
        upcoming.forEach((index, offset) => {
            const track = tracks[index];
            const copy = seen.get(track.id) ?? 0;
            seen.set(track.id, copy + 1);
            items.push({ kind: "next", key: `next-${track.id}-${copy}`, track, index, offset });
        });
    }
    return items;
}

const styles = StyleSheet.create({
    panel: { flex: 1, backgroundColor: colors.background },
    top: { paddingHorizontal: 16, paddingBottom: 4 },
    grip: {
        alignSelf: "center",
        width: 40,
        height: 4,
        borderRadius: 2,
        backgroundColor: colors.faint,
        marginTop: 8,
        marginBottom: 6,
    },
    titleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
    title: { color: colors.text, fontSize: 20, fontWeight: "700" },
    header: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 16,
        paddingTop: 18,
        paddingBottom: 6,
    },
    headerText: { color: colors.muted, fontSize: 13, fontWeight: "700", textTransform: "uppercase" },
    clear: { color: colors.muted, fontSize: 13 },
    handle: { paddingLeft: 10 },
});
