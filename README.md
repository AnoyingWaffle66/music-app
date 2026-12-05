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

The phone works on its own, like the desktop app. On first start it asks for your music folder (usually Music) and plays what's in it. Playlists, Liked Songs, albums and artists all work without a server.

Without a server, the phone also does everything itself:

- **Search and download:** it searches online and downloads songs into the music folder, with its own copy of yt-dlp, which it updates once a day.
- **Spotify import:** you connect Spotify with your own Spotify app's Client ID, as on the desktop.
- **Deleting songs:** deleted songs go to Android's trash, which keeps them for 30 days. Restore them from Settings → Deleted songs.

To share one library with your other devices, set the server up from the desktop app first. Then, on the phone:

1. Open Settings → Server → Join a server, and enter the same address, username and password.
2. The phone adds its own key to the server, so the password is used once and never stored.
3. It pairs by itself.
4. It copies its playlists and likes to the server, once. It uploads the songs in its music folder that the server lacks, keeping their folders. A song is the same on every device because its id comes from the audio, so nothing is duplicated.

From then on, it reconnects by itself, for example over Tailscale. If the server only accepts SSH keys, the app shows the phone's key and a command to add it.

While the server is joined but can't be reached, downloads land in the music folder and upload later.

Playlists and Liked Songs from the server can be downloaded to the phone to play without the server. Changes made offline sync when the server is back.

Settings → Server → Leave asks first:

- **Copy back first:** the server's playlists, likes and deleted songs are added to the phone's own, and the server songs the phone already holds are saved into the music folder.
- **Just leave:** the phone's own playlists and likes from before it joined come back.

Either way the server keeps running for your other devices. If the server is removed from the desktop app, the phone goes back to its own music by itself.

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

Expo Go won't work for the phone app, because of its native modules (SSH, and `crates/music-core` built for Android). Its Gradle build compiles the Rust part itself, so you need:

- `rustup target add aarch64-linux-android`
- `cargo install cargo-ndk`
- the Android NDK, which comes with Android Studio

Then build with `pnpm --filter @music/mobile android`, and run `pnpm dev:mobile`. A release APK comes from `./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a` in `apps/mobile/android`. It's signed with the app's own key, which stays outside the repo: put its path, alias and passwords in `~/.gradle/gradle.properties` as `MUSIC_RELEASE_STORE_FILE`, `MUSIC_RELEASE_STORE_PASSWORD`, `MUSIC_RELEASE_KEY_ALIAS` and `MUSIC_RELEASE_KEY_PASSWORD` (see `apps/mobile/plugins/with-android-release-signing.js`). Without them, a release build stops. Keep a backup of the key: an APK signed with any other key can't update installed copies. EAS cloud builds would need Rust and cargo-ndk installed on the build machine first.

`pnpm dev:server` runs a server locally with `apps/server/server.dev.toml`. It keeps its data in `apps/server/dev-data/` and its music in `apps/server/dev-library/`.
