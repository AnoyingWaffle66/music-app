import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { colors } from "./theme";

interface DropdownProps<T extends string> {
    label: string;
    /** Shown on the button; may be something not in `options` ("Custom"). */
    shown: string;
    options: readonly { value: T; label: string }[];
    value: T | null;
    disabled?: boolean;
    onChange: (value: T) => void;
}

/** A button showing the choice; pressed, a list of the choices to pick from. */
export function Dropdown<T extends string>({ label, shown, options, value, disabled, onChange }: DropdownProps<T>) {
    const [open, setOpen] = useState(false);

    return (
        <>
            <Pressable
                onPress={() => setOpen(true)}
                disabled={disabled}
                style={[styles.button, disabled && styles.disabled]}
                accessibilityRole="button"
                accessibilityLabel={`${label}: ${shown}`}
            >
                <Text style={styles.buttonText}>{shown}</Text>
                <MaterialIcons name="arrow-drop-down" size={22} color={colors.muted} />
            </Pressable>
            <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
                <Pressable style={styles.backdrop} onPress={() => setOpen(false)}>
                    <View style={styles.box}>
                        <Text style={styles.title}>{label}</Text>
                        <ScrollView>
                            {options.map(option => {
                                const chosen = option.value === value;
                                return (
                                    <Pressable
                                        key={option.value}
                                        style={styles.option}
                                        onPress={() => {
                                            setOpen(false);
                                            onChange(option.value);
                                        }}
                                    >
                                        <Text style={[styles.optionText, chosen && styles.chosenText]}>{option.label}</Text>
                                        {chosen && <MaterialIcons name="check" size={20} color={colors.accent} />}
                                    </Pressable>
                                );
                            })}
                        </ScrollView>
                    </View>
                </Pressable>
            </Modal>
        </>
    );
}

const styles = StyleSheet.create({
    button: {
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 4,
        paddingVertical: 6,
        paddingLeft: 14,
        paddingRight: 8,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: colors.border,
    },
    disabled: { opacity: 0.4 },
    buttonText: { color: colors.text, fontSize: 14 },
    backdrop: {
        flex: 1,
        backgroundColor: "rgba(0,0,0,0.6)",
        justifyContent: "center",
        padding: 32,
    },
    box: {
        maxHeight: "80%",
        backgroundColor: colors.surface,
        borderRadius: 14,
        paddingVertical: 16,
        gap: 8,
    },
    title: { color: colors.text, fontSize: 18, fontWeight: "600", paddingHorizontal: 20 },
    option: {
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "center",
        paddingVertical: 12,
        paddingHorizontal: 20,
    },
    optionText: { color: colors.text, fontSize: 16 },
    chosenText: { color: colors.accent, fontWeight: "600" },
});
