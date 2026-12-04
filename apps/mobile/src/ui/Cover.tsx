import { Image } from "expo-image";
import { MaterialIcons } from "@expo/vector-icons";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useCover } from "../playback/covers";
import { colors } from "./theme";

export function Cover({ trackId, albumArt, size, style }: {
    trackId: string | null | undefined;
    albumArt?: string;
    size: number;
    style?: StyleProp<ViewStyle>;
}) {
    const uri = useCover(trackId, albumArt);
    const radius = Math.max(4, size / 16);

    return (
        <View
            style={[
                {
                    width: size,
                    height: size,
                    borderRadius: radius,
                    backgroundColor: colors.raised,
                    alignItems: "center",
                    justifyContent: "center",
                },
                style,
            ]}
        >
            {uri ? (
                // Rounded by the image itself: clipping the box (overflow: hidden) is a
                // costly path clip on Android, redrawn whenever anything on screen moves.
                <Image source={{ uri }} style={{ width: size, height: size, borderRadius: radius }} contentFit="cover" transition={150} />
            ) : (
                <MaterialIcons name="music-note" size={size * 0.45} color={colors.faint} />
            )}
        </View>
    );
}
