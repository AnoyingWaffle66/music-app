#!/usr/bin/env node
// Stops a release build of the desktop app that would ship without the
// server program, since the app can't set up a server without it.
// Runs before `tauri build` (see beforeBuildCommand in tauri.conf.json).

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const program = join(root, "apps", "desktop", "src-tauri", "resources", "server", "music-server-x86_64-linux");

if (!existsSync(program)) {
    console.error(`The server program is missing: ${program}
The app would be built without it and couldn't set up servers.
Run \`pnpm build:server-linux\` first, or build everything with \`pnpm release:desktop\`.`);
    process.exit(1);
}
