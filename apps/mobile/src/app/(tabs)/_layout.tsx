import { MaterialIcons } from "@expo/vector-icons";
import { BottomTabBar, Tabs } from "expo-router/tabs";
import { View } from "react-native";
import { ConnectionBanner } from "../../ui/ConnectionBanner";
import { MiniPlayer } from "../../ui/MiniPlayer";
import { colors } from "../../ui/theme";

type IconName = keyof typeof MaterialIcons.glyphMap;

function TabIcon({ name, color, size }: { name: IconName; color: unknown; size: number }) {
    return <MaterialIcons name={name} color={String(color ?? colors.faint)} size={size} />;
}

export default function TabsLayout() {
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
                options={{
                    title: "Songs",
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
