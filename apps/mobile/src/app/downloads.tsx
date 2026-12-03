import { ScrollView, Pressable, StyleSheet, Text, View } from "react-native";
import { Image } from "expo-image";
import { MaterialIcons } from "@expo/vector-icons";
import type { VideoCandidate } from "@music/shared-types";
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
    needsChoice: "No sure match: pick the right video",
    failed: "Failed",
};

/** Downloads into the server's library, and songs whose audio is being replaced. */
export default function DownloadsScreen() {
    const jobs = useDownloads(state => state.jobs);
    const redownloads = useDownloads(state => state.redownloads);
    const list = Object.values(jobs);
    const replacing = Object.values(redownloads);
    const failed = list.some(isRestartable);

    if (list.length === 0 && replacing.length === 0) {
        return (
            <View style={styles.emptyBox}>
                <MaterialIcons name="file-download-done" size={48} color={colors.faint} />
                <Text style={styles.empty}>Nothing downloading. Search Online on the Songs tab to add songs.</Text>
            </View>
        );
    }

    return (
        <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
            {list.length > 0 && (
                <View style={styles.sectionHead}>
                    <Text style={styles.section}>Downloads</Text>
                    {failed && (
                        <Pressable onPress={clearFailed} hitSlop={8}>
                            <Text style={styles.link}>Clear failed</Text>
                        </Pressable>
                    )}
                </View>
            )}
            {list.map(job => (
                <JobRow key={job.track.recordingId} job={job} />
            ))}
            {replacing.length > 0 && (
                <View style={styles.sectionHead}>
                    <Text style={styles.section}>Replacing audio</Text>
                </View>
            )}
            {replacing.map(job => (
                <RedownloadRow key={job.trackId} job={job} />
            ))}
        </ScrollView>
    );
}

function JobRow({ job }: { job: DownloadJob }) {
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
                {restartable && (
                    <Pressable onPress={() => void startDownload(track)} hitSlop={8} style={styles.icon}>
                        <MaterialIcons name="refresh" size={22} color={colors.text} />
                    </Pressable>
                )}
                <Pressable onPress={() => cancelDownload(track.recordingId)} hitSlop={8} style={styles.icon}>
                    <MaterialIcons name="close" size={22} color={colors.muted} />
                </Pressable>
            </View>

            <Text style={[styles.state, job.state === "failed" && { color: colors.danger }]}>
                {job.state === "failed" && job.error ? job.error : STATE_LABELS[job.state]}
                {job.state === "downloading" && job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ""}
            </Text>
            {!restartable && <Progress value={job.state === "downloading" ? job.progress : null} />}

            {job.state === "needsChoice" && (
                <View style={styles.candidates}>
                    {job.candidates.map(candidate => (
                        <Candidate key={candidate.url} candidate={candidate} onPick={() => void startDownload(track, candidate.url)} />
                    ))}
                    <Pressable
                        style={styles.paste}
                        onPress={() =>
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
                            )
                        }
                    >
                        <MaterialIcons name="link" size={20} color={colors.text} />
                        <Text style={styles.title}>Paste a YouTube link…</Text>
                    </Pressable>
                </View>
            )}
        </View>
    );
}

function Candidate({ candidate, onPick }: { candidate: VideoCandidate; onPick: () => void }) {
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
    candidates: { gap: 4, marginTop: 4 },
    candidate: { flexDirection: "row", gap: 12, padding: 6, borderRadius: 8, alignItems: "center" },
    candidateTitle: { color: colors.text, fontSize: 14 },
    thumb: { width: 96, height: 54, borderRadius: 4, backgroundColor: colors.raised },
    paste: { flexDirection: "row", alignItems: "center", gap: 12, padding: 10 },
});
