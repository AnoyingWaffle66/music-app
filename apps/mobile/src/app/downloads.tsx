import { useCallback, useState } from "react";
import { Modal, ScrollView, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Image } from "expo-image";
import { useFocusEffect } from "expo-router";
import { MaterialIcons } from "@expo/vector-icons";
import type { OnlineTrack, VideoCandidate } from "@music/shared-types";
import { setDownloadsPaused, useDownloadsPaused } from "../online/download-pause";
import {
    YOUTUBE_LINK,
    cancelDownload,
    cancelRedownload,
    clearFailed,
    isRestartable,
    startDownload,
    useDownloads,
    type DownloadJob,
    type RedownloadJob,
} from "../online/download-store";
import { MatchSheet } from "../online/MatchSheet";
import { useSession } from "../server/session";
import { loadImports, retryItem, skipItem, useImports, type ImportItem } from "../spotify/import-store";
import { DurationDiff } from "../ui/DurationDiff";
import { formatTime } from "../ui/format";
import { promptText } from "../ui/prompt-store";
import { colors } from "../ui/theme";
import { notify } from "../ui/toast-store";

const STATE_LABELS: Record<DownloadJob["state"], string> = {
    queued: "Queued",
    preparing: "Preparing",
    matching: "Finding the audio on YouTube",
    downloading: "Downloading",
    tagging: "Saving to the library",
    needsChoice: "No confident match on YouTube. Choose a source.",
    failed: "Failed",
};

/**
 * Downloads (into the server's library, or the phone's music folder), Spotify
 * import songs that need a hand, and songs whose audio is being replaced.
 */
export default function DownloadsScreen() {
    const jobs = useDownloads(state => state.jobs);
    const redownloads = useDownloads(state => state.redownloads);
    const items = useImports(state => state.items);
    const paused = useDownloadsPaused();
    const list = Object.values(jobs);
    const replacing = Object.values(redownloads);
    const attention = list.filter(isRestartable);
    const running = list.filter(job => !isRestartable(job));
    const failed = attention.filter(job => job.state === "failed");
    const importItems = Object.values(items);
    const unmatched = importItems.filter(item => item.status === "unmatched" || item.status === "cancelled");
    // Songs still being matched, and matched ones whose download isn't listed
    // (yet, or any more); the rest show as downloads.
    const waitingImports = importItems.filter(
        item =>
            item.status === "pending" ||
            item.status === "matching" ||
            (item.status === "downloading" && !(item.online && jobs[item.online.recordingId])),
    ).length;
    // By recording id; the sheet closes by itself once the job moves on.
    const [choosing, setChoosing] = useState<string | null>(null);
    const choosingJob = choosing ? jobs[choosing] : undefined;
    const [matching, setMatching] = useState<ImportItem | null>(null);

    // Again once connected: opened before the connection was up, the server's import isn't known yet.
    const connected = useSession(state => state.status.kind === "online");
    useFocusEffect(
        useCallback(() => {
            void loadImports();
        }, [connected]), // eslint-disable-line react-hooks/exhaustive-deps
    );

    const waiting = running.filter(job => job.state === "queued").length + waitingImports;
    const downloading = running.length - running.filter(job => job.state === "queued").length;
    const busy = running.length + waitingImports > 0;
    const attentionCount = attention.length + unmatched.length;
    const nothing = list.length === 0 && replacing.length === 0 && unmatched.length === 0 && waitingImports === 0;

    const pauseBar = (paused || busy) && (
        <View style={styles.pauseBar}>
            <Text style={styles.pauseText}>
                {paused
                    ? waiting > 0
                        ? `Paused · ${waiting} waiting`
                        : "Paused"
                    : [downloading > 0 && `${downloading} downloading`, waiting > 0 && `${waiting} waiting`].filter(Boolean).join(" · ") ||
                      "Downloading"}
            </Text>
            <Pressable
                onPress={() => void setDownloadsPaused(!paused)}
                style={({ pressed }) => [styles.pill, paused && styles.pillOn, pressed && { opacity: 0.7 }]}
            >
                <MaterialIcons name={paused ? "play-arrow" : "pause"} size={18} color={colors.text} />
                <Text style={styles.pillLabel}>{paused ? "Resume" : "Pause"}</Text>
            </Pressable>
        </View>
    );

    if (nothing) {
        return (
            <View style={{ flex: 1 }}>
                {pauseBar}
                <View style={styles.emptyBox}>
                    <MaterialIcons name="file-download-done" size={48} color={colors.faint} />
                    <Text style={styles.empty}>Nothing downloading. Search Online on the Songs tab to add songs.</Text>
                </View>
            </View>
        );
    }

    return (
        <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
            {pauseBar}
            {attentionCount > 0 && (
                <View style={styles.sectionHead}>
                    <Text style={styles.section}>Needs attention · {attentionCount}</Text>
                    <View style={styles.headActions}>
                        {failed.length > 0 && (
                            <Pressable onPress={() => failed.forEach(job => void startDownload(job.track))} hitSlop={8}>
                                <Text style={styles.link}>Retry failed</Text>
                            </Pressable>
                        )}
                        {attention.length > 0 && (
                            <Pressable onPress={clearFailed} hitSlop={8}>
                                <Text style={styles.link}>Clear</Text>
                            </Pressable>
                        )}
                    </View>
                </View>
            )}
            {attention.map(job => (
                <JobRow key={job.track.recordingId} job={job} onChoose={() => setChoosing(job.track.recordingId)} />
            ))}
            {unmatched.slice(0, 50).map(item => (
                <ImportRow key={item.spotify.spotifyId} item={item} onFindMatch={() => setMatching(item)} />
            ))}
            {unmatched.length > 50 && <Text style={styles.more}>and {unmatched.length - 50} more in Import from Spotify…</Text>}
            {running.length > 0 && (
                <View style={styles.sectionHead}>
                    <Text style={styles.section}>In progress · {running.length}</Text>
                </View>
            )}
            {running.map(job => (
                <JobRow key={job.track.recordingId} job={job} paused={paused} />
            ))}
            {waitingImports > 0 && (
                <Text style={styles.more}>
                    {waitingImports} {waitingImports === 1 ? "song" : "songs"} from the Spotify import waiting{paused ? " (paused)" : ""}
                </Text>
            )}
            {replacing.length > 0 && (
                <View style={styles.sectionHead}>
                    <Text style={styles.section}>Replacing audio</Text>
                </View>
            )}
            {replacing.map(job => (
                <RedownloadRow key={job.trackId} job={job} />
            ))}
            <SourceSheet job={choosingJob?.state === "needsChoice" ? choosingJob : null} onClose={() => setChoosing(null)} />
            <MatchSheet item={matching} onClose={() => setMatching(null)} />
        </ScrollView>
    );
}

/** A Spotify import song that wasn't found online, or whose download was dismissed. */
function ImportRow({ item, onFindMatch }: { item: ImportItem; onFindMatch: () => void }) {
    const id = item.spotify.spotifyId;
    const cancelled = item.status === "cancelled";

    return (
        <View style={styles.job}>
            <View style={styles.row}>
                <View style={[styles.cover, styles.noCover]}>
                    <Text style={styles.badge}>Spotify</Text>
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.title} numberOfLines={1}>
                        {item.spotify.title}
                    </Text>
                    <Text style={styles.subtitle} numberOfLines={1}>
                        {item.spotify.artists.join(", ")}
                    </Text>
                </View>
                {cancelled && item.online && (
                    <Pressable onPress={() => void retryItem(id)} hitSlop={8} style={styles.icon} accessibilityLabel="Retry">
                        <MaterialIcons name="refresh" size={22} color={colors.text} />
                    </Pressable>
                )}
                <Pressable onPress={onFindMatch} hitSlop={8} style={({ pressed }) => [styles.choose, pressed && { backgroundColor: colors.border }]}>
                    <Text style={styles.chooseLabel}>{cancelled ? "Pick another…" : "Find match…"}</Text>
                </Pressable>
                <Pressable onPress={() => void skipItem(id)} hitSlop={8} style={styles.icon} accessibilityLabel="Skip this song">
                    <MaterialIcons name="close" size={22} color={colors.muted} />
                </Pressable>
            </View>
            <Text style={[styles.state, { color: colors.warning }]} numberOfLines={2}>
                {item.error ?? "No confident match online."}
            </Text>
        </View>
    );
}

function JobRow({ job, onChoose, paused }: { job: DownloadJob; onChoose?: () => void; paused?: boolean }) {
    const { track } = job;
    const restartable = isRestartable(job);

    return (
        <View style={styles.job}>
            <View style={styles.row}>
                {track.coverUrl ? (
                    <Image source={{ uri: track.coverUrl }} style={styles.cover} contentFit="cover" />
                ) : (
                    <View style={[styles.cover, styles.noCover]}>
                        <MaterialIcons name="music-note" size={20} color={colors.faint} />
                    </View>
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.title} numberOfLines={1}>
                        {track.title}
                    </Text>
                    <Text style={styles.subtitle} numberOfLines={1}>
                        {track.artistCredit}
                    </Text>
                </View>
                {job.state === "needsChoice" && (
                    <Pressable
                        onPress={onChoose}
                        hitSlop={8}
                        style={({ pressed }) => [styles.choose, pressed && { backgroundColor: colors.border }]}
                    >
                        <Text style={styles.chooseLabel}>Choose…</Text>
                    </Pressable>
                )}
                {job.state === "failed" && (
                    <Pressable onPress={() => void startDownload(track)} hitSlop={8} style={styles.icon}>
                        <MaterialIcons name="refresh" size={22} color={colors.text} />
                    </Pressable>
                )}
                <Pressable onPress={() => cancelDownload(track.recordingId)} hitSlop={8} style={styles.icon}>
                    <MaterialIcons name="close" size={22} color={colors.muted} />
                </Pressable>
            </View>

            <Text
                style={[
                    styles.state,
                    job.state === "failed" && { color: colors.danger },
                    job.state === "needsChoice" && { color: colors.warning },
                ]}
            >
                {job.state === "failed" && job.error ? job.error : job.state === "queued" && paused ? "Paused" : STATE_LABELS[job.state]}
                {job.state === "downloading" && job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ""}
            </Text>
            {!restartable && <Progress value={job.state === "downloading" ? job.progress : null} />}
        </View>
    );
}

/** The videos YouTube found for a song with no sure match, and a pasted link, in a sheet. */
function SourceSheet({ job, onClose }: { job: DownloadJob | null; onClose: () => void }) {
    const insets = useSafeAreaInsets();
    const track = job?.track;
    const expected = track?.lengthMs != null ? track.lengthMs / 1000 : null;

    const pick = (url: string) => {
        onClose();
        if (track) void startDownload(track, url);
    };

    const pasteLink = () => {
        if (!track) return;
        onClose();
        promptText(
            "Download from a YouTube link",
            "https://www.youtube.com/watch?v=…",
            "",
            url => {
                if (!YOUTUBE_LINK.test(url)) {
                    notify("That isn't a YouTube link.");
                    return;
                }
                void startDownload(track, url);
            },
            { confirm: "Download", keyboard: "url" },
        );
    };

    return (
        <Modal visible={job !== null} transparent animationType="slide" onRequestClose={onClose}>
            <Pressable style={styles.backdrop} onPress={onClose} />
            {job && track && (
                <View style={[styles.sheet, { paddingBottom: insets.bottom + 8 }]}>
                    <View style={styles.sheetHead}>
                        <Text style={styles.title} numberOfLines={1}>
                            Choose a source for “{track.title}”
                        </Text>
                        <Text style={styles.subtitle} numberOfLines={1}>
                            {[track.artistCredit, expected !== null ? formatTime(expected) : null].filter(Boolean).join(" · ")}
                        </Text>
                        <Text style={[styles.subtitle, { marginTop: 6 }]}>
                            No video matched confidently. Pick the right one, or paste a YouTube link.
                        </Text>
                    </View>
                    <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={styles.candidates}>
                        {job.candidates.length === 0 && (
                            <Text style={[styles.subtitle, { padding: 10 }]}>YouTube returned no videos for this song.</Text>
                        )}
                        {job.candidates.map(candidate => (
                            <Candidate key={candidate.url} track={track} candidate={candidate} onPick={() => pick(candidate.url)} />
                        ))}
                    </ScrollView>
                    <Pressable style={({ pressed }) => [styles.paste, pressed && { backgroundColor: colors.raised }]} onPress={pasteLink}>
                        <MaterialIcons name="link" size={20} color={colors.text} />
                        <Text style={styles.title}>Paste a YouTube link…</Text>
                    </Pressable>
                </View>
            )}
        </Modal>
    );
}

function Candidate({ track, candidate, onPick }: { track: OnlineTrack; candidate: VideoCandidate; onPick: () => void }) {
    return (
        <Pressable onPress={onPick} style={({ pressed }) => [styles.candidate, pressed && { backgroundColor: colors.raised }]}>
            {candidate.thumbnailUrl ? (
                <Image source={{ uri: candidate.thumbnailUrl }} style={styles.thumb} contentFit="cover" />
            ) : (
                <View style={[styles.thumb, styles.noCover]} />
            )}
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.candidateTitle} numberOfLines={2}>
                    {candidate.title}
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                    {[candidate.channel, candidate.duration !== null ? formatTime(candidate.duration) : null].filter(Boolean).join(" · ")}
                </Text>
            </View>
            <DurationDiff expected={track.lengthMs !== null ? track.lengthMs / 1000 : null} actual={candidate.duration} />
        </Pressable>
    );
}

function RedownloadRow({ job }: { job: RedownloadJob }) {
    const label = job.phase === "preparing" ? "Preparing" : job.phase === "replacing" ? "Replacing the file" : "Downloading";
    return (
        <View style={styles.job}>
            <View style={styles.row}>
                <View style={[styles.cover, styles.noCover]}>
                    <MaterialIcons name="autorenew" size={22} color={colors.muted} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.title} numberOfLines={1}>
                        {job.title}
                    </Text>
                    <Text style={styles.subtitle}>
                        {label}
                        {job.phase === "downloading" && job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ""}
                    </Text>
                </View>
                <Pressable onPress={() => cancelRedownload(job.trackId)} hitSlop={8} style={styles.icon}>
                    <MaterialIcons name="close" size={22} color={colors.muted} />
                </Pressable>
            </View>
            <Progress value={job.phase === "downloading" ? job.progress : null} />
        </View>
    );
}

/** A bar: filled to `value` (0–1), or a faint full bar while the amount isn't known. */
function Progress({ value }: { value: number | null }) {
    return (
        <View style={styles.track}>
            <View
                style={[
                    styles.fill,
                    value === null ? { width: "100%", opacity: 0.25 } : { width: `${Math.round(Math.min(1, value) * 100)}%` },
                ]}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    emptyBox: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 32 },
    empty: { color: colors.muted, textAlign: "center" },
    sectionHead: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 16,
        paddingTop: 20,
        paddingBottom: 8,
    },
    section: { color: colors.muted, fontSize: 13, fontWeight: "600", textTransform: "uppercase" },
    link: { color: colors.accent, fontSize: 13, fontWeight: "600" },
    headActions: { flexDirection: "row", gap: 16 },
    pauseBar: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        marginHorizontal: 16,
        marginTop: 12,
        padding: 12,
        borderRadius: 10,
        backgroundColor: colors.surface,
    },
    pauseText: { flex: 1, color: colors.muted, fontSize: 13 },
    pill: {
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        backgroundColor: colors.raised,
        borderRadius: 16,
        paddingLeft: 10,
        paddingRight: 14,
        paddingVertical: 7,
    },
    pillOn: { backgroundColor: colors.accentFill },
    pillLabel: { color: colors.text, fontSize: 14, fontWeight: "600" },
    badge: { color: "#1ed760", fontSize: 10, fontWeight: "700" },
    more: { color: colors.muted, fontSize: 13, paddingHorizontal: 16, paddingVertical: 10 },
    job: {
        paddingHorizontal: 16,
        paddingVertical: 10,
        gap: 6,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.border,
    },
    row: { flexDirection: "row", alignItems: "center", gap: 12 },
    cover: { width: 46, height: 46, borderRadius: 4, backgroundColor: colors.raised },
    noCover: { alignItems: "center", justifyContent: "center" },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    icon: { padding: 4 },
    state: { color: colors.muted, fontSize: 12 },
    track: { height: 3, borderRadius: 2, backgroundColor: colors.raised, overflow: "hidden" },
    fill: { height: 3, backgroundColor: colors.accent },
    candidates: { gap: 4, paddingHorizontal: 10 },
    choose: { backgroundColor: colors.raised, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 6 },
    chooseLabel: { color: colors.text, fontSize: 13, fontWeight: "600" },
    backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" },
    sheet: {
        maxHeight: "80%",
        backgroundColor: colors.surface,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        paddingTop: 8,
    },
    sheetHead: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12 },
    candidate: { flexDirection: "row", gap: 12, padding: 6, borderRadius: 8, alignItems: "center" },
    candidateTitle: { color: colors.text, fontSize: 14 },
    thumb: { width: 96, height: 54, borderRadius: 4, backgroundColor: colors.raised },
    paste: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, paddingVertical: 14 },
});
