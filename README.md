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

## The phone app

Set the server up from the desktop app first. Then, on the phone:

1. Open the app and enter the same address, username and password.
2. The phone adds its own key to the server, so the password is used once and never stored.
3. It pairs by itself and shows the server's library.

From then on, it reconnects by itself, for example over Tailscale. If the server only accepts SSH keys, the app shows the phone's key and a command to add it.

Playlists and Liked Songs can be downloaded to the phone to play without the server. Changes made offline sync when the server is back.

The Devices tab shows what your other devices are playing. You can take their playback over with Play here, or control them remotely.

Gestures:

- **Any song:** swipe right to add it to the queue.
- **Queue:** swipe left to remove a song, and drag the ≡ handle to move it. Drag a song from "Next from …" up into "Queued" to queue it there.
- **Player:** swipe up (or tap the queue icon at the bottom right) to open the queue, and down to close the player. On the queue, pull the header (or the list, from the top) down to return to the player.
- **Artwork and mini player:** swipe sideways for the next or previous song.
- **Playlists and Liked Songs:** tap Edit to remove or reorder songs, then Save.

Reordering Liked Songs needs the server from this version, so upgrade it from the desktop app.

## Developing

`pnpm build:server-linux` builds the Linux server program that the app bundles and uploads. It needs one of these: `cargo-zigbuild` (with zig), Rust in WSL, or Docker.

`pnpm release:desktop` builds the server program and then the app's installers, which carry it, so people installing the app need nothing else. A plain `tauri build` stops if the server program hasn't been built.

The phone app needs a development build because of its native SSH module, so Expo Go won't work. There are two ways to get one:

- With Android Studio installed: `pnpm --filter @music/mobile android`, then `pnpm dev:mobile`.
- Without it: `npx eas-cli@latest build -p android --profile development` (or `--profile preview` for an installable APK), run in `apps/mobile`.

`pnpm dev:server` runs a server locally with `apps/server/server.dev.toml`. It keeps its data in `apps/server/dev-data/` and its music in `apps/server/dev-library/`.
