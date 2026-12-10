import { useCallback, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCollections } from "../../library/collections-store";
import { loadDeletedSongs, useDeletedSongs } from "../../library/deleted-songs";
import { ensureFolderPermission, pickMusicFolder, chooseDefaultMusicFolder, useFolder } from "../../library/folder";
import { refreshLibrary, rescanFolder, useLibrary } from "../../library/library-store";
import { leaveServer, resetLeaving, useLeaving, type LeaveChoice } from "../../server/leave";
import { runSync, useSync } from "../../server/sync";
import { uploadFromPhone, useUploads } from "../../online/upload";
import { CACHE_LIMITS_MB, clearCache, storageUse, trimCache, type StorageUse } from "../../playback/song-cache";
import { useServerFolderProblem } from "../../server/library-status";
import { deviceName, serverClient, useSession } from "../../server/session";
import { usePeerSession } from "../../peer/peer-session";
import { settings, updateSettings, useSettings } from "../../settings";
import { Button } from "../../ui/Button";
import { EqualizerSettings } from "../../ui/EqualizerSettings";
import { formatBytes, songCount } from "../../ui/format";
import { promptText } from "../../ui/prompt-store";
import { notify, previewToast } from "../../ui/toast-store";
import { colors } from "../../ui/theme";

const AMBIENT_SECONDS = [0, 10, 30, 60];

export default function SettingsScreen() {
    const server = useSettings(state => state.server);
    const status = useSession(state => state.status);
    const tracks = useLibrary(state => state.tracks.length);
    const pending = useCollections(state => state.pending);
    const toasts = useSettings(state => state.toasts);
    const toastPosition = useSettings(state => state.toastPosition);
    const [use, setUse] = useState<StorageUse | null>(null);
    const [name, setName] = useState(deviceName());
    const deleted = useDeletedSongs(state => state.songs.length);
    const deletedLoaded = useDeletedSongs(state => state.loaded);
    const [scanning, setScanning] = useState(false);
    const [serverVersion, setServerVersion] = useState<string | null>(null);
    const uploading = useUploads(state => state.progress);
    const lastUpload = useUploads(state => state.last);
    const cacheLimitMb = useSettings(state => state.cacheLimitMb);
    const songQuality = useSettings(state => state.songQuality);
    /** Whether the server can make smaller copies (null: not known yet, or an older server). */
    const [canConvert, setCanConvert] = useState<boolean | null>(null);
    const keepAwake = useSettings(state => state.playerKeepAwake);
    const ambientAfter = useSettings(state => state.ambientAfterSeconds);
    const online = status.kind === "online";
    const musicFolder = useSettings(state => state.musicFolder);
    const folderSongs = useFolder(state => state.paths.size);
    const permission = useFolder(state => state.permission);
    const sync = useSync();
    const folderProblem = useServerFolderProblem(state => state.problem);
    const leaving = useLeaving();
    const peer = useSettings(state => state.peer);
    // A number, not a list: a new `[]` each time would re-render forever.
    const peersOnline = usePeerSession(
        state => state.status?.devices.filter(device => !device.thisDevice && device.online).length ?? 0,
    );

    /** Rescans the music folder; with a server, the server's library too. */
    const rescan = async () => {
        if (!server) {
            setScanning(true);
            await refreshLibrary().finally(() => setScanning(false));
            return;
        }
        setScanning(true);
        try {
            await rescanFolder();
            const client = await serverClient();
            await client.scanLibrary();
            // The scan runs on the server: wait for it, then show what changed.
            for (let i = 0; i < 120; i++) {
                const state = await client.libraryStatus();
                if (!state.scanning) {
                    if (state.error) notify(`The scan failed: ${state.error}`);
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
            await refreshLibrary();
        } catch {
            notify("Couldn't scan: the server can't be reached.");
        } finally {
            setScanning(false);
        }
    };

    useFocusEffect(
        useCallback(() => {
            setUse(storageUse());
            void loadDeletedSongs();
            void ensureFolderPermission(false);
            if (!settings().server) return;
            void serverClient()
                .then(client => {
                    void client
                        .info()
                        .then(info => {
                            setServerVersion(info.version);
                            setCanConvert(info.canConvertSongs ?? null);
                        })
                        .catch(() => {});
                    return client.devices();
                })
                .then(devices => {
                    const me = devices.find(device => device.current);
                    if (me) setName(me.name);
                })
                .catch(() => {});
        }, []),
    );

    const statusText =
        status.kind === "online"
            ? "Connected"
            : status.kind === "connecting"
              ? status.step
              : status.kind === "offline"
                ? `Offline: ${status.message}`
                : "Not joined";

    const chooseFolder = async () => {
        if (await pickMusicFolder()) void rescanFolder();
    };

    const askLeave = () =>
        Alert.alert(
            "Leave the server?",
            "This phone goes back to its own music folder, playlists and likes. The server keeps running for your other devices.",
            [
                { text: "Cancel", style: "cancel" },
                { text: "Just leave", style: "destructive", onPress: () => void leave("leave") },
                { text: "Copy back first", onPress: () => void leave("copyBack") },
            ],
        );

    const leave = async (choice: LeaveChoice) => {
        if (await leaveServer(choice)) notify("Left the server. This phone plays its own music again.");
    };

    return (
        <ScrollView contentContainerStyle={styles.content}>
            <Section title="Music folder">
                <Line label="Folder" value={musicFolder ?? "Not chosen"} />
                <Line label="Songs in it" value={musicFolder ? songCount(folderSongs) : "—"} />
                {permission === "denied" && (
                    <Text style={styles.note}>The app can’t see your music: allow “Music and audio” when asked, or in Android’s settings.</Text>
                )}
                <View style={styles.row}>
                    <Button title={musicFolder ? "Change" : "Choose a folder"} kind="secondary" onPress={() => void chooseFolder()} />
                    {!musicFolder && (
                        <Button
                            title="Use Music"
                            kind="secondary"
                            onPress={() =>
                                void ensureFolderPermission(true).then(granted => {
                                    if (!granted) return;
                                    chooseDefaultMusicFolder(true);
                                    void rescanFolder();
                                })
                            }
                        />
                    )}
                </View>
                <Text style={styles.note}>
                    {server
                        ? "Its songs that the server doesn't have are uploaded to it, keeping their folders, and play from here."
                        : "The songs on this phone. Downloads go here too."}
                </Text>
            </Section>

            <Section title="Library">
                <Line label="Songs" value={songCount(tracks)} />
                {pending > 0 && <Line label="Waiting to sync" value={pending === 1 ? "1 change" : `${pending} changes`} />}
                <Pressable onPress={() => router.push("/deleted")} style={({ pressed }) => [styles.line, pressed && { opacity: 0.6 }]}>
                    <Text style={styles.label}>Deleted songs</Text>
                    <View style={styles.link}>
                        <Text style={styles.value}>{deletedLoaded ? String(deleted) : "—"}</Text>
                        <MaterialIcons name="chevron-right" size={22} color={colors.muted} />
                    </View>
                </Pressable>
                <Button
                    title="Rescan the library"
                    kind="secondary"
                    busy={scanning}
                    disabled={server !== null && !online}
                    onPress={() => void rescan()}
                />
            </Section>

            <Section title="Sync devices">
                <Pressable onPress={() => router.push("/peer")} style={({ pressed }) => [styles.line, pressed && { opacity: 0.6 }]}>
                    <Text style={styles.label}>{peer ? "Syncing with your devices" : "Sync with your computer"}</Text>
                    <View style={styles.link}>
                        <Text style={styles.value}>
                            {peer ? (peersOnline > 0 ? `${peersOnline} online` : "None online") : server ? "Off" : "Set up"}
                        </Text>
                        <MaterialIcons name="chevron-right" size={22} color={colors.muted} />
                    </View>
                </Pressable>
                <Text style={styles.note}>
                    Keep playlists, likes and songs in step with your computer on the same Wi-Fi, with no server.
                </Text>
            </Section>

            <Section title="Server">
                {server ? (
                    <>
                        <Line label="Name" value={server.serverName} />
                        <Line label="Address" value={`${server.user}@${server.host}`} />
                        {serverVersion && <Line label="Version" value={`v${serverVersion}`} />}
                        <Line label="Status" value={statusText} />
                        {folderProblem && (
                            <Text style={[styles.note, { color: colors.warning }]}>
                                {folderProblem} If the songs don&apos;t come back once the drive is remounted, restart the
                                server from the computer (Settings → Server).
                            </Text>
                        )}
                        {sync.running && (
                            <Line
                                label="Syncing"
                                value={sync.upload ? `Uploading ${sync.upload.done} of ${sync.upload.total}` : (sync.step ?? "…")}
                            />
                        )}
                        {!sync.running && sync.error && <Text style={styles.note}>Sync failed: {sync.error}</Text>}
                        {!sync.running && sync.syncedAt && (
                            <Line label="Synced" value={new Date(sync.syncedAt).toLocaleTimeString()} />
                        )}
                        {online && !sync.running && <Button title="Sync now" kind="secondary" onPress={() => void runSync()} />}
                        <Text style={styles.label}>Song quality</Text>
                        <View style={styles.choices}>
                            {(
                                [
                                    ["original", "Original"],
                                    ["small", "Smaller"],
                                ] as const
                            ).map(([value, label]) => {
                                const chosen = songQuality === value;
                                return (
                                    <Pressable
                                        key={value}
                                        onPress={() => updateSettings({ songQuality: value })}
                                        style={[styles.choice, chosen && styles.chosen]}
                                    >
                                        <Text style={[styles.choiceText, chosen && styles.chosenText]}>{label}</Text>
                                    </Pressable>
                                );
                            })}
                        </View>
                        <Text style={styles.note}>
                            {songQuality === "small" && canConvert === false
                                ? "The server can’t make smaller copies: install ffmpeg on it (for example sudo apt install ffmpeg). Until then songs come as they are."
                                : "Smaller: songs come at 128 kbps, so they download several times faster on a slow connection, at a little less quality. Songs already on the phone stay as they are."}
                        </Text>
                        <Text style={styles.note}>
                            The server is set up and managed from the desktop app: installing and upgrading it, where the music is kept,
                            and removing it.
                        </Text>
                        {leaving.phase === "working" ? (
                            <Line
                                label={leaving.step}
                                value={leaving.progress ? `${leaving.progress.done} of ${leaving.progress.total}` : ""}
                            />
                        ) : (
                            <Button title="Leave this server" kind="danger" onPress={askLeave} />
                        )}
                        {leaving.phase === "error" && (
                            <Pressable onPress={resetLeaving}>
                                <Text style={styles.note}>{leaving.message}</Text>
                            </Pressable>
                        )}
                    </>
                ) : (
                    <>
                        <Text style={styles.note}>
                            This phone plays its own music. Join the server you set up in the desktop app to share one library,
                            playlists and likes between your devices; this phone’s songs, playlists and likes are copied to it.
                        </Text>
                        <Button
                            title="Join a server"
                            kind="secondary"
                            disabled={peer}
                            onPress={() => router.push("/setup")}
                        />
                        {peer && (
                            <Text style={styles.note}>
                                This phone syncs with your devices directly. To use a server, move the library to it from the computer.
                            </Text>
                        )}
                    </>
                )}
            </Section>

            <Section title="Add music">
                <Pressable onPress={() => router.push("/spotify")} style={({ pressed }) => [styles.line, pressed && { opacity: 0.6 }]}>
                    <Text style={styles.label}>Import from Spotify</Text>
                    <MaterialIcons name="chevron-right" size={22} color={colors.muted} />
                </Pressable>
                <Pressable onPress={() => router.push("/downloads")} style={({ pressed }) => [styles.line, pressed && { opacity: 0.6 }]}>
                    <Text style={styles.label}>Downloads</Text>
                    <MaterialIcons name="chevron-right" size={22} color={colors.muted} />
                </Pressable>
                <Pressable
                    onPress={() => void uploadFromPhone()}
                    disabled={(server !== null && !online) || uploading !== null}
                    style={({ pressed }) => [styles.line, (pressed || (server !== null && !online)) && { opacity: 0.6 }]}
                >
                    <Text style={styles.label}>{server ? "Upload songs from this phone" : "Add songs from your files"}</Text>
                    {uploading ? (
                        <Text style={styles.value}>
                            {uploading.done + 1} of {uploading.total}
                        </Text>
                    ) : (
                        <MaterialIcons name="upload" size={22} color={colors.muted} />
                    )}
                </Pressable>
                {uploading ? (
                    <Text style={styles.note} numberOfLines={1}>
                        Sending “{uploading.current}”…
                    </Text>
                ) : (
                    lastUpload && <Text style={styles.note}>{lastUpload}</Text>
                )}
            </Section>

            {server && <Section title="This phone">
                <Line label="Name on the server" value={name} />
                <Button
                    title="Rename"
                    kind="secondary"
                    onPress={() =>
                        promptText("Rename this phone", "Name", name, async value => {
                            try {
                                const device = await (await serverClient()).renameCurrentDevice(value);
                                setName(device.name);
                            } catch {
                                notify("Couldn't rename: the server can't be reached.");
                            }
                        })
                    }
                />
            </Section>}

            <Section title="Player">
                <View style={styles.line}>
                    <Text style={styles.label}>Keep the screen on</Text>
                    <Switch
                        value={keepAwake}
                        onValueChange={value => updateSettings({ playerKeepAwake: value })}
                        trackColor={{ true: colors.accent }}
                        thumbColor={colors.text}
                    />
                </View>
                <Text style={styles.note}>While the player is open and a song is playing.</Text>
                <Text style={styles.label}>Hide the controls</Text>
                <View style={[styles.choices, { flexWrap: "wrap" }]}>
                    {AMBIENT_SECONDS.map(seconds => {
                        const chosen = ambientAfter === seconds;
                        return (
                            <Pressable
                                key={seconds}
                                onPress={() => updateSettings({ ambientAfterSeconds: seconds })}
                                style={[styles.choice, chosen && styles.chosen]}
                            >
                                <Text style={[styles.choiceText, chosen && styles.chosenText]}>
                                    {seconds === 0 ? "Never" : seconds < 60 ? `After ${seconds} s` : `After ${seconds / 60} min`}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
                <Text style={styles.note}>
                    With no touch for that long while a song plays, the player shows just the artwork, title and progress. Touch to bring the
                    controls back.
                </Text>
            </Section>

            <Section title="Equalizer">
                <EqualizerSettings />
            </Section>

            <Section title="Messages">
                <View style={styles.line}>
                    <Text style={styles.label}>Show messages</Text>
                    <Switch value={toasts} onValueChange={value => updateSettings({ toasts: value })}
                        trackColor={{ true: colors.accent }}
                        thumbColor={colors.text}
                    />
                </View>
                <View style={styles.line}>
                    <Text style={styles.label}>Position</Text>
                    <View style={styles.choices}>
                        {(["top", "bottom"] as const).map(position => {
                            const chosen = toastPosition === position;
                            return (
                                <Pressable
                                    key={position}
                                    onPress={() => updateSettings({ toastPosition: position })}
                                    style={[styles.choice, chosen && styles.chosen]}
                                >
                                    <Text style={[styles.choiceText, chosen && styles.chosenText]}>
                                        {position === "top" ? "Top" : "Bottom"}
                                    </Text>
                                </Pressable>
                            );
                        })}
                    </View>
                </View>
                <Text style={styles.note}>Short messages such as “Added to the queue” or why a song couldn’t play.</Text>
                <Button title="Show an example" kind="secondary" onPress={previewToast} />
            </Section>

            <Section title="Storage">
                <Line label="Downloaded songs" value={use ? `${use.keptFiles} · ${formatBytes(use.keptBytes)}` : "—"} />
                <Line label="Recently played (cache)" value={use ? `${use.cachedFiles} · ${formatBytes(use.cachedBytes)}` : "—"} />
                <Text style={styles.label}>Cache size</Text>
                <View style={[styles.choices, { flexWrap: "wrap" }]}>
                    {CACHE_LIMITS_MB.map(limit => {
                        const chosen = cacheLimitMb === limit;
                        return (
                            <Pressable
                                key={limit}
                                onPress={() => {
                                    updateSettings({ cacheLimitMb: limit });
                                    void trimCache().then(() => setUse(storageUse()));
                                }}
                                style={[styles.choice, chosen && styles.chosen]}
                            >
                                <Text style={[styles.choiceText, chosen && styles.chosenText]}>
                                    {limit < 1024 ? `${limit} MB` : `${limit / 1024} GB`}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
                <Text style={styles.note}>
                    Songs you play are kept here so they start straight away next time; the oldest go when it’s full. Downloaded songs don’t
                    count.
                </Text>
                <Button
                    title="Clear cache"
                    kind="secondary"
                    onPress={() => {
                        clearCache();
                        setUse(storageUse());
                    }}
                />
            </Section>
        </ScrollView>
    );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <View style={styles.section}>
            <Text style={styles.sectionTitle}>{title}</Text>
            {children}
        </View>
    );
}

function Line({ label, value }: { label: string; value: string }) {
    return (
        <View style={styles.line}>
            <Text style={styles.label}>{label}</Text>
            <Text style={styles.value} numberOfLines={2}>
                {value}
            </Text>
        </View>
    );
}

const styles = StyleSheet.create({
    content: { padding: 16, gap: 16 },
    /** A card, like the desktop app's settings sections. */
    section: {
        gap: 12,
        padding: 16,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
        backgroundColor: colors.surface,
    },
    sectionTitle: { color: colors.text, fontSize: 17, fontWeight: "700" },
    line: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 16 },
    choices: { flexDirection: "row", gap: 8 },
    row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
    link: { flexDirection: "row", alignItems: "center", gap: 4 },
    choice: {
        paddingVertical: 6,
        paddingHorizontal: 14,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: colors.border,
    },
    chosen: { borderColor: colors.accent, backgroundColor: colors.raised },
    choiceText: { color: colors.muted, fontSize: 14 },
    chosenText: { color: colors.accent, fontWeight: "600" },
    label: { color: colors.text, fontSize: 15 },
    value: {
        color: colors.muted,
        fontSize: 15,
        flexShrink: 1,
        textAlign: "right",
    },
    note: { color: colors.muted, fontSize: 13, lineHeight: 19 },
});
