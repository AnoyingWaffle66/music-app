// Which CPU types the Android build includes (gradle's reactNativeArchitectures).
// React Native's default is all four (arm 32/64-bit and x86 32/64-bit for
// emulators), which makes a ~110 MB APK; phones from the last several years
// only need arm64-v8a. Override one build with
// `./gradlew assembleRelease -PreactNativeArchitectures=x86_64` (e.g. for an emulator).
const { withGradleProperties } = require("expo/config-plugins");

module.exports = function withAndroidAbis(config, { abis = ["arm64-v8a"] } = {}) {
    return withGradleProperties(config, config => {
        const value = abis.join(",");
        const existing = config.modResults.find(item => item.type === "property" && item.key === "reactNativeArchitectures");
        if (existing) existing.value = value;
        else config.modResults.push({ type: "property", key: "reactNativeArchitectures", value });
        return config;
    });
};
