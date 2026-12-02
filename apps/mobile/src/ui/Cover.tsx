import { Image } from "expo-image";
import { MaterialIcons } from "@expo/vector-icons";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useCover } from "../playback/covers";
import { colors } from "./theme";

export function Cover({ trackId, size, style }: { trackId: string | null | undefined; size: number; style?: StyleProp<ViewStyle> }) {
    const uri = useCover(trackId);
    const radius = Math.max(4, size / 16);

    return (
        <View
            style={[
                {
                    width: size,
                    height: size,
                    borderRadius: radius,
                    backgroundColor: colors.raised,
                    overflow: "hidden",
                    alignItems: "center",
                    justifyContent: "center",
                },
                style,
            ]}
        >
            {uri ? (
                <Image source={{ uri }} style={{ width: size, height: size }} contentFit="cover" transition={150} />
            ) : (
                <MaterialIcons name="music-note" size={size * 0.45} color={colors.faint} />
            )}
        </View>
    );
}
