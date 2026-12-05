// Android setup the music-core module needs:
// - reading the music folder: READ_MEDIA_AUDIO (Android 13+), else the
//   storage permissions; Android 10 needs legacy storage to read by path;
// - peer sync: finding devices with mDNS needs a Wi-Fi multicast lock;
// - saving songs into a folder outside Music/Download on Android 11+:
//   MANAGE_EXTERNAL_STORAGE ("All files access"), asked for only then;
// - yt-dlp's Python runs as a program from the app's native
//   library folder, so native libraries are extracted on install.
const { withAndroidManifest, withAppBuildGradle, AndroidConfig } = require("expo/config-plugins");

function withLegacyStorage(config) {
    return withAndroidManifest(config, config => {
        const app = AndroidConfig.Manifest.getMainApplicationOrThrow(config.modResults);
        app.$["android:requestLegacyExternalStorage"] = "true";
        app.$["android:extractNativeLibs"] = "true";
        return config;
    });
}

const PACKAGING = `
// music-core: yt-dlp's Python runs from the extracted native libraries.
android.packagingOptions.jniLibs.useLegacyPackaging = true
`;

function withExtractedLibraries(config) {
    return withAppBuildGradle(config, config => {
        if (!config.modResults.contents.includes("music-core: yt-dlp")) {
            config.modResults.contents += PACKAGING;
        }
        return config;
    });
}

module.exports = function withMusicCore(config) {
    config = AndroidConfig.Permissions.withPermissions(config, [
        "android.permission.READ_MEDIA_AUDIO",
        "android.permission.READ_EXTERNAL_STORAGE",
        "android.permission.WRITE_EXTERNAL_STORAGE",
        "android.permission.MANAGE_EXTERNAL_STORAGE",
        "android.permission.ACCESS_WIFI_STATE",
        "android.permission.CHANGE_WIFI_MULTICAST_STATE",
    ]);
    config = withLegacyStorage(config);
    return withExtractedLibraries(config);
};
