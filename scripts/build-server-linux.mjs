#!/usr/bin/env node
// Builds music-server for Linux x86_64 as one static file (musl), and puts
// it where the desktop app bundles it: the app uploads it to a user's
// server when setting the server up over SSH.
//
//   pnpm build:server-linux
//
// Uses the first available of:
//   1. cargo-zigbuild  (cargo install cargo-zigbuild, plus zig)
//   2. WSL with Rust   (Windows: rustup inside the default WSL distro)
//   3. Docker          (any OS with a running Docker)

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "x86_64-unknown-linux-musl";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "apps", "desktop", "src-tauri", "resources", "server", "music-server-x86_64-linux");

function works(command, args) {
    const result = spawnSync(command, args, { stdio: "ignore", shell: process.platform === "win32" });
    return result.status === 0;
}

function run(command, args, options = {}) {
    console.log(`> ${command} ${args.join(" ")}`);
    execFileSync(command, args, { stdio: "inherit", cwd: root, shell: process.platform === "win32", ...options });
}

/** One argument holding a whole shell script. On Windows `run` goes through
 *  cmd, which needs it quoted; elsewhere there's no shell and the quotes
 *  would reach `sh -c` literally. */
function scriptArg(script) {
    return process.platform === "win32" ? `"${script}"` : script;
}

/** WSL path of a Windows path: D:\a\b -> /mnt/d/a/b */
function wslPath(path) {
    return path.replace(/^([A-Za-z]):/, (_, drive) => `/mnt/${drive.toLowerCase()}`).replaceAll("\\", "/");
}

function buildWithZig() {
    run("rustup", ["target", "add", TARGET]);
    run("cargo", ["zigbuild", "--release", "-p", "music-server", "--target", TARGET]);
    return join(root, "target", TARGET, "release", "music-server");
}

function buildWithWsl() {
    // Its own target dir: the Windows build's files mean nothing to Linux.
    const script = [
        "set -e",
        `cd '${wslPath(root)}'`,
        "source ~/.cargo/env 2>/dev/null || true",
        `rustup target add ${TARGET}`,
        `CC_x86_64_unknown_linux_musl=musl-gcc cargo build --release -p music-server --target ${TARGET} --target-dir target/linux`,
    ].join(" && ");
    run("wsl.exe", ["--", "bash", "-lc", scriptArg(script)]);
    return join(root, "target", "linux", TARGET, "release", "music-server");
}

function buildWithDocker() {
    const steps = [
        "apk add --no-cache musl-dev gcc g++ make cmake perl",
        "cargo build --release -p music-server --target-dir target/linux-docker",
    ];
    // The container runs as root: hand the build output back to us.
    if (process.getuid) steps.push(`chown -R ${process.getuid()}:${process.getgid()} target/linux-docker`);
    const script = steps.join(" && ");
    run("docker", [
        "run", "--rm",
        "-v", `${root}:/src`,
        "-v", "music-server-cargo:/usr/local/cargo/registry",
        "-w", "/src",
        "rust:1-alpine",
        "sh", "-c", scriptArg(script),
    ]);
    return join(root, "target", "linux-docker", "release", "music-server");
}

let built;

// cargo-zigbuild finds zig itself (also the pip "ziglang" package).
if (works("cargo", ["zigbuild", "--help"])) {
    built = buildWithZig();
} else if (process.platform === "win32" && works("wsl.exe", ["--", "bash", "-lc", "'source ~/.cargo/env 2>/dev/null; command -v cargo && command -v musl-gcc'"])) {
    built = buildWithWsl();
} else if (works("docker", ["info"])) {
    built = buildWithDocker();
} else {
    console.error(`No way to build for Linux was found. Install one of:
  - zig and cargo-zigbuild:   pip install ziglang && cargo install cargo-zigbuild
  - (Windows) Rust in WSL:    wsl -- bash -lc "curl https://sh.rustup.rs -sSf | sh -s -- -y && sudo apt install -y musl-tools"
  - Docker (running)`);
    process.exit(1);
}

if (!existsSync(built)) {
    console.error(`The build finished but ${built} is missing.`);
    process.exit(1);
}

mkdirSync(dirname(output), { recursive: true });
copyFileSync(built, output);
console.log(`\nServer for Linux x86_64: ${output}`);
