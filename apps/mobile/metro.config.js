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

// One React for the whole bundle: the app's (pinned by Expo). The desktop
// uses a newer React, so pnpm gives some shared libraries (zustand) their own
// nested copy, and two Reacts break hooks ("Invalid hook call").
const upstream = config.resolver.resolveRequest;
const fromApp = path.join(__dirname, "package.json");

config.resolver.resolveRequest = (context, moduleName, platform) => {
    const resolve = upstream ?? context.resolveRequest;
    if (moduleName === "react" || moduleName.startsWith("react/")) {
        return resolve({ ...context, originModulePath: fromApp }, moduleName, platform);
    }
    return resolve(context, moduleName, platform);
};

module.exports = config;
