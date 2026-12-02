// Expo's default Metro config already watches the whole workspace. The one
// addition: the shared @music/* packages, which pnpm links inside this app's
// node_modules (junctions on Windows, which Metro doesn't resolve there).
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const packages = path.resolve(__dirname, "../../packages");

config.resolver.extraNodeModules = {
    ...config.resolver.extraNodeModules,
    "@music/api-client": path.join(packages, "api-client"),
    "@music/queue": path.join(packages, "queue"),
    "@music/shared-types": path.join(packages, "shared-types"),
    "@music/shuffle": path.join(packages, "shuffle"),
    "@music/sync": path.join(packages, "sync"),
};

module.exports = config;
