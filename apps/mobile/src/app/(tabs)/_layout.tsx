import { MaterialIcons } from "@expo/vector-icons";
import { BottomTabBar, Tabs } from "expo-router/tabs";
import { router } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { useActiveDownloadCount } from "../../online/download-store";
import { ConnectionBanner } from "../../ui/ConnectionBanner";
import { useSettings } from "../../settings";
import { MiniPlayer } from "../../ui/MiniPlayer";
import { showLibraryTop } from "../../ui/search-query";
import { colors } from "../../ui/theme";

type IconName = keyof typeof MaterialIcons.glyphMap;

function TabIcon({ name, color, size }: { name: IconName; color: unknown; size: number }) {
    return <MaterialIcons name={name} color={String(color ?? colors.faint)} size={size} />;
}

/** Opens Downloads; the badge counts what's running there. */
function DownloadsButton() {
    const count = useActiveDownloadCount();
    return (
        <Pressable onPress={() => router.push("/downloads")} hitSlop={10} style={{ marginRight: 16 }}>
            <MaterialIcons name="file-download" size={24} color={colors.text} />
            {count > 0 && (
                <View
                    style={{
                        position: "absolute",
                        top: -4,
                        right: -8,
                        minWidth: 16,
                        height: 16,
                        borderRadius: 8,
                        paddingHorizontal: 3,
                        backgroundColor: colors.accentFill,
                        alignItems: "center",
                        justifyContent: "center",
                    }}
                >
                    <Text style={{ color: colors.text, fontSize: 10, fontWeight: "700" }}>{count}</Text>
                </View>
            )}
        </Pressable>
    );
}

export default function TabsLayout() {
    // Devices are the server's: other devices playing, and remote control.
    const hasServer = useSettings(state => state.server !== null);

    return (
        <Tabs
            safeAreaInsets={{ bottom: 0 }}
            screenOptions={{
                headerStyle: { backgroundColor: colors.background },
                headerTintColor: colors.text,
                headerShadowVisible: false,
                tabBarStyle: {
                    backgroundColor: colors.background,
                    borderTopColor: colors.border,
                },
                tabBarActiveTintColor: colors.text,
                tabBarInactiveTintColor: colors.faint,
                sceneStyle: { backgroundColor: colors.background },
                header: undefined,
            }}
            tabBar={props => (
                <View style={{ backgroundColor: colors.background }}>
                    <MiniPlayer />
                    <BottomTabBar {...props} />
                </View>
            )}
            screenLayout={({ children }) => (
                <View style={{ flex: 1 }}>
                    <ConnectionBanner />
                    {children}
                </View>
            )}
        >
            <Tabs.Screen
                name="index"
                listeners={({ navigation }) => ({
                    // Tapping Songs while on it: back to the top, search cleared.
                    tabPress: () => {
                        if (navigation.isFocused()) showLibraryTop();
                    },
                })}
                options={{
                    title: "Songs",
                    headerRight: () => <DownloadsButton />,
                    tabBarIcon: props => <TabIcon name="library-music" {...props} />,
                }}
            />
            <Tabs.Screen
                name="playlists"
                options={{
                    title: "Playlists",
                    tabBarIcon: props => <TabIcon name="queue-music" {...props} />,
                }}
            />
            <Tabs.Screen
                name="devices"
                options={{
                    href: hasServer ? undefined : null,
                    title: "Devices",
                    tabBarIcon: props => <TabIcon name="devices" {...props} />,
                }}
            />
            <Tabs.Screen
                name="settings"
                options={{
                    title: "Settings",
                    tabBarIcon: props => <TabIcon name="settings" {...props} />,
                }}
            />
        </Tabs>
    );
}
