# Self-hosted Music Player

Cross-platform music player centered on local libraries and an optional self-hosted server.

## Commands

```powershell
pnpm dev:server
pnpm dev:desktop
pnpm dev:mobile
```

## Your own server

In the app, Settings > Server sets up a server from nothing. You need:

- A Linux computer (Intel/AMD, x86_64) you can log in to over SSH, for example through Tailscale.
- Its address, your username, and your password if there is one.

The app does the rest:

- It installs the server program under `~/.music-server` on your account and runs it in the background.
- It asks which folder on the server holds the music (`~/Music` by default, or e.g. a mounted drive at `/mnt/music`). You can change it later in Settings → Server.
- It reaches the server through SSH only, so there are no ports to open.
- It gives each device its own key, so the password is used once and never stored.
- If the server only accepts SSH keys (no passwords), it signs in with your own key: one in `~/.ssh` without a passphrase, or one loaded in your SSH agent (`ssh-add`). Otherwise it shows this device's key and a command to add it. Run that command on a computer that can already log in, then set up again.

Other devices join by setting up with the same login. Removing the server from the app asks whether to copy everything back first.

## Developing

`pnpm build:server-linux` builds the Linux server program that the app bundles and uploads. It needs one of these: `cargo-zigbuild` (with zig), Rust in WSL, or Docker.

`pnpm release:desktop` builds the server program and then the app's installers, which carry it, so people installing the app need nothing else. A plain `tauri build` stops if the server program hasn't been built.

`pnpm dev:server` runs a server locally with `apps/server/server.dev.toml`. It keeps its data in `apps/server/dev-data/` and its music in `apps/server/dev-library/`.
