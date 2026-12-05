// Signs release builds with the app's own key instead of React Native's debug
// key, which is public: anyone could sign an APK that installs as an update.
//
// The key and its passwords never enter the repo. They come from Gradle
// properties, normally in ~/.gradle/gradle.properties:
//
//   MUSIC_RELEASE_STORE_FILE=C:/Users/<you>/.android-signing/music-app-release.jks
//   MUSIC_RELEASE_STORE_PASSWORD=...
//   MUSIC_RELEASE_KEY_ALIAS=music-app
//   MUSIC_RELEASE_KEY_PASSWORD=...
//
// Without them, debug builds work as before and a release build stops with an
// error, rather than quietly signing with the debug key. Losing the key means
// installed copies can't be updated, only uninstalled and installed again.
const { withAppBuildGradle } = require("expo/config-plugins");

const MARKER = "MUSIC_RELEASE_STORE_FILE";

const RELEASE_CONFIG = `
        release {
            if (project.hasProperty('${MARKER}')) {
                storeFile file(${MARKER})
                storePassword MUSIC_RELEASE_STORE_PASSWORD
                keyAlias MUSIC_RELEASE_KEY_ALIAS
                keyPassword MUSIC_RELEASE_KEY_PASSWORD
            }
        }`;

const CHECK = `
gradle.taskGraph.whenReady { graph ->
    if (!project.hasProperty('${MARKER}') && graph.allTasks.any { it.project == project && it.name.toLowerCase().contains('release') }) {
        throw new GradleException("Release signing isn't set up: add ${MARKER} and the other MUSIC_RELEASE_* properties to ~/.gradle/gradle.properties (see plugins/with-android-release-signing.js).")
    }
}
`;

module.exports = function withAndroidReleaseSigning(config) {
    return withAppBuildGradle(config, config => {
        let gradle = config.modResults.contents;
        if (gradle.includes(MARKER)) return config;

        const withConfig = gradle.replace(/signingConfigs\s*\{/, match => match + RELEASE_CONFIG);
        const withRelease = withConfig.replace(
            /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
            "$1signingConfig signingConfigs.release",
        );
        if (withConfig === gradle || withRelease === withConfig) {
            throw new Error("with-android-release-signing: build.gradle no longer has the expected signingConfigs/buildTypes blocks");
        }
        config.modResults.contents = withRelease + CHECK;
        return config;
    });
};
