// Android setup the SSH module needs:
// - cleartext HTTP to 127.0.0.1 only (the tunnel to the server is local;
//   the SSH connection itself is encrypted), via a network security config;
// - BouncyCastle's duplicate META-INF files left out of the APK.
const fs = require("fs");
const path = require("path");
const { withAndroidManifest, withAppBuildGradle, withDangerousMod, AndroidConfig } = require("expo/config-plugins");

const CONFIG_NAME = "music_network_security_config";
const CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
`;

function withNetworkSecurityConfig(config) {
    config = withDangerousMod(config, [
        "android",
        async config => {
            const dir = path.join(config.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, `${CONFIG_NAME}.xml`), CONFIG_XML);
            return config;
        },
    ]);

    return withAndroidManifest(config, config => {
        const app = AndroidConfig.Manifest.getMainApplicationOrThrow(config.modResults);
        app.$["android:networkSecurityConfig"] = `@xml/${CONFIG_NAME}`;
        return config;
    });
}

const EXCLUDES = `
// music-ssh: BouncyCastle ships the same metadata files in each jar.
android.packagingOptions.resources.excludes += [
    "META-INF/versions/9/OSGI-INF/MANIFEST.MF",
    "META-INF/BCKEY.DSA",
    "META-INF/BCKEY.SF",
]
`;

function withPackagingExcludes(config) {
    return withAppBuildGradle(config, config => {
        if (!config.modResults.contents.includes("music-ssh: BouncyCastle")) {
            config.modResults.contents += EXCLUDES;
        }
        return config;
    });
}

module.exports = function withMusicSsh(config) {
    config = AndroidConfig.Permissions.withPermissions(config, ["android.permission.INTERNET"]);
    config = withNetworkSecurityConfig(config);
    return withPackagingExcludes(config);
};
