import { useCallback, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { leaveServer } from "../../app-start";
import { useCollections } from "../../library/collections-store";
import { loadDeletedSongs, useDeletedSongs } from "../../library/deleted-songs";
import { refreshLibrary, useLibrary } from "../../library/library-store";
import { uploadFromPhone, useUploads } from "../../online/upload";
import { CACHE_LIMITS_MB, clearCache, storageUse, trimCache, type StorageUse } from "../../playback/song-cache";
import { deviceName, serverClient, SETUP_ON_DESKTOP, useSession } from "../../server/session";
import { updateSettings, useSettings } from "../../settings";
import { Button } from "../../ui/Button";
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
    const uploading = useUploads(state => state.progress);
    const lastUpload = useUploads(state => state.last);
    const cacheLimitMb = useSettings(state => state.cacheLimitMb);
    const keepAwake = useSettings(state => state.playerKeepAwake);
    const ambientAfter = useSettings(state => state.ambientAfterSeconds);
    const online = status.kind === "online";

    const rescan = async () => {
        setScanning(true);
        try {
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
            void serverClient()
                .then(client => client.devices())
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

    return (
        <ScrollView contentContainerStyle={styles.content}>
            <Section title="Server">
                <Line label="Name" value={server?.serverName ?? "—"} />
                <Line label="Address" value={server ? `${server.user}@${server.host}` : "—"} />
                <Line label="Status" value={statusText} />
                <Line label="Library" value={songCount(tracks)} />
                {pending > 0 && <Line label="Waiting to sync" value={pending === 1 ? "1 change" : `${pending} changes`} />}
                <Pressable onPress={() => router.push("/deleted")} style={({ pressed }) => [styles.line, pressed && { opacity: 0.6 }]}>
                    <Text style={styles.label}>Deleted songs</Text>
                    <View style={styles.link}>
                        <Text style={styles.value}>{deletedLoaded ? String(deleted) : "—"}</Text>
                        <MaterialIcons name="chevron-right" size={22} color={colors.muted} />
                    </View>
                </Pressable>
                <Button title="Rescan the library" kind="secondary" busy={scanning} disabled={!online} onPress={() => void rescan()} />
                <Text style={styles.note}>
                    The server is set up and managed from the desktop app: installing and upgrading it, where the music is kept, and
                    removing it.
                </Text>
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
                    disabled={!online || uploading !== null}
                    style={({ pressed }) => [styles.line, (pressed || !online) && { opacity: 0.6 }]}
                >
                    <Text style={styles.label}>Upload songs from this phone</Text>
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

            <Section title="This phone">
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
            </Section>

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

            <Section title="Leave">
                <Text style={styles.note}>Signing out unpairs this phone and removes its downloaded songs. {SETUP_ON_DESKTOP}</Text>
                <Button
                    title="Sign out of this server"
                    kind="danger"
                    onPress={() =>
                        Alert.alert(
                            "Sign out?",
                            "This phone is unpaired and its downloaded songs are removed. Your music stays on the server.",
                            [
                                { text: "Cancel", style: "cancel" },
                                {
                                    text: "Sign out",
                                    style: "destructive",
                                    onPress: () => void leaveServer(),
                                },
                            ],
                        )
                    }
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
