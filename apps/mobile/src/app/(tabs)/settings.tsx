import { useCallback, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { leaveServer } from "../../app-start";
import { useCollections } from "../../library/collections-store";
import { useLibrary } from "../../library/library-store";
import { clearCache, storageUse, type StorageUse } from "../../playback/song-cache";
import { deviceName, serverClient, SETUP_ON_DESKTOP, useSession } from "../../server/session";
import { useSettings } from "../../settings";
import { Button } from "../../ui/Button";
import { formatBytes, songCount } from "../../ui/format";
import { promptText } from "../../ui/prompt-store";
import { notify } from "../../ui/toast-store";
import { colors } from "../../ui/theme";

export default function SettingsScreen() {
    const server = useSettings(state => state.server);
    const status = useSession(state => state.status);
    const tracks = useLibrary(state => state.tracks.length);
    const pending = useCollections(state => state.pending);
    const [use, setUse] = useState<StorageUse | null>(null);
    const [name, setName] = useState(deviceName());

    useFocusEffect(
        useCallback(() => {
            setUse(storageUse());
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
                <Text style={styles.note}>
                    The server is set up and managed from the desktop app: installing and upgrading it, where the music is kept, and
                    removing it.
                </Text>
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

            <Section title="Storage">
                <Line label="Downloaded songs" value={use ? `${use.keptFiles} · ${formatBytes(use.keptBytes)}` : "—"} />
                <Line label="Recently played (cache)" value={use ? `${use.cachedFiles} · ${formatBytes(use.cachedBytes)}` : "—"} />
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
    content: { padding: 16, gap: 24 },
    section: { gap: 10 },
    sectionTitle: {
        color: colors.muted,
        fontSize: 13,
        fontWeight: "700",
        textTransform: "uppercase",
        letterSpacing: 0.6,
    },
    line: { flexDirection: "row", justifyContent: "space-between", gap: 16 },
    label: { color: colors.text, fontSize: 15 },
    value: {
        color: colors.muted,
        fontSize: 15,
        flexShrink: 1,
        textAlign: "right",
    },
    note: { color: colors.muted, fontSize: 13, lineHeight: 19 },
});
