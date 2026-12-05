
# Repository Architecture

This document describes the purpose of each directory and the responsibilities assigned to its contents.

## Repository Structure

```text
music-app/
├── apps/
│   ├── desktop/
│   ├── mobile/
│   └── server/
│
├── packages/
│   ├── shared-types/
│   ├── core/
│   ├── shuffle/
│   ├── queue/
│   ├── library/
│   └── api-client/
│
├── crates/
│   └── music-core/
│
├── workers/
│   └── media-processor/
│
├── infrastructure/
│   ├── docker/
│   └── database/
│
├── docs/
│
├── package.json
├── pnpm-workspace.yaml
├── turbo.json
├── tsconfig.base.json
├── .gitignore
└── .npmrc
```

## 1. Applications — `apps/`

Contains the applications and services that run as separate processes or user-facing programs.

### `apps/desktop/`

**Technology:** Tauri 2, React, TypeScript, Rust.

Contains the desktop music player for Windows, Linux, and macOS.

Responsibilities:

- Desktop user interface.
- Local music playback.
- Local music directory selection and scanning.
- Track, album, artist, and playlist browsing.
- Playback controls and queue interaction.
- Local settings and cached library data.
- Communication with the self-hosted server.
- Offline music downloads.
- Desktop operating-system integration.

React and TypeScript implement the interface and application logic. Rust provides access to native desktop functionality. Audio playback is implemented behind the shared playback interface defined in `packages/core/`.

### `apps/mobile/`

**Technology:** React Native, Expo (SDK 58, Expo Router), TypeScript, a local Kotlin module for SSH, and one for `crates/music-core` (Rust, over JNI).

The mobile player, Android first. Like the desktop, it works on its own and can join a server later; there's no mode to choose (see §8). It can join a server the desktop app has set up. Installing, upgrading, the server's music folder and removing the server stay on the desktop, and the app says so on its setup screen.

Without a server (`modules/music-core`, `crates/music-mobile`):

- **music-core on the phone:** `crates/music-mobile` is a `cdylib` that wraps `music-core`, built without its `recycle-bin` feature, behind one JNI call: a method name and JSON arguments in, `{ok}` or `{err}` out. Download progress and the Spotify login page go to Kotlin through a listener. The module's Gradle build runs `cargo ndk` for arm64. On Android, reqwest trusts the system's CA files (`music-core/src/http.rs`), not rustls-platform-verifier, which would need JNI setup.
- **Music folder:** chosen with Android's folder picker and turned into a path (`src/library/folder.ts`), then read by path with the "Music and audio" permission. The same scan, index and content ids as the desktop, so ids match a server's.
- **Playlists and likes:** `LocalJsonUserLibraryStore` from `@music/sync`, in `<app files>/users/local/library.json`, written by music-core.
- **Search, downloads, Spotify:** music-core's own `online` and `spotify` code. yt-dlp comes from youtubedl-android: its Python and QuickJS, without its ffmpeg. Kotlin hands music-core the command and environment it needs (`ToolPaths` with `prefix_args` and `env`, `OnlineService::with_tools`). Spotify imports run in the app, as on the desktop (`src/spotify/import-store.ts`).
- **Deleting:** songs go to Android's trash through `MediaStore.createTrashRequest`, which Android asks about itself. The list is kept in `music-deleted-songs`.

How it reaches the server:

- **SSH:** the same way as the desktop. `modules/music-ssh` is an Expo module over the sshj library. It signs in with the phone's own Ed25519 key, then no authentication (for Tailscale SSH), then the password, then keyboard-interactive. It remembers the host key and refuses one that changed. It runs commands with their values on stdin, and forwards a local port to the server's `127.0.0.1:<port>`. Its config plugin allows plain HTTP only to `127.0.0.1`, for the tunnel.
- **Joining:** with a password, the phone adds its key to `authorized_keys` (the desktop's own command), reads the port from `~/.music-server/server.toml`, starts the server if it isn't answering, and pairs with `music-server pairing-code --json`. If the server only accepts keys, the app shows the phone's key and a command to add it. The device key and token are kept in `expo-secure-store`.

What it does:

- **Playback:** a `@music/queue` queue, played through an `expo-audio` playlist that holds only the previous, current and next songs. That way the lock screen's next/previous buttons work and songs play without gaps. Songs in the music folder play from it. The player can't sign its own requests, so every other song is fetched to a file first (`src/playback/song-cache.ts`), and the next songs are prefetched.
- **Playlists, likes and sync:** from `@music/sync`, with offline changes queued in SQLite key-value storage.
- **Offline playlists:** downloaded playlists keep their songs in the app's document folder. Other played songs sit in a size-capped cache.
- **Devices:** playback reporting, Play here, remote control, carrying out other devices' commands, and history.

Development needs a dev build (`expo run:android`), because Expo Go can't load the native modules. Building needs Rust with the `aarch64-linux-android` target and `cargo-ndk`.

### `apps/server/`

**Technology:** Rust, axum, SQLite (rusqlite, compiled in).

The optional self-hosted server (`music-server`). It runs the same `crates/music-core` code as the desktop's local mode, behind an HTTP API under `/api`.

There are no user accounts: the server is the user's own account on a Linux machine, and every device that uses it shares the same library, playlists and history.

How the desktop app installs and reaches it (`apps/desktop/src-tauri/src/ssh/`):

- **Reaching it:** the app reaches the server over SSH, usually through Tailscale. The server listens on 127.0.0.1 only, and the app talks to it through a local SSH tunnel.
- **Installing:** the app installs the server under `~/.music-server` (program, `server.toml`, `data/`) and runs it with `music-server service install`, which uses a systemd user unit or a detached process plus an `@reboot` crontab line. Before a new install it asks where the music goes (`library_dir`, `~/Music` by default; any folder the account can write to, such as `/mnt/music`). A device joining an existing server isn't asked. Settings → Server → Storage can move it later: the app rewrites `library_dir` and restarts the server, which scans the new folder. Removing the server deletes `~/.music-server` only, so a music folder outside it stays.
- **Upgrading:** the app upgrades the server when it carries a newer build.
- **Pairing:** each device pairs automatically. It gets a one-time code with `music-server pairing-code --json` over SSH and receives a device token, which it sends as `Authorization: Bearer`. The server stores only hashes of codes and tokens.

Responsibilities:

- HTTP API endpoints and device pairing.
- Server settings that any paired device can change (library folder, download naming, trash, yt-dlp, Spotify Client ID).
- Server-side music library metadata.
- Playlist and favorite storage.
- Device and library synchronization.
- Playback progress and listening history.
- Access to music files stored on the server.
- Database access.

Boot settings (listen address, data folder, name, reverse proxy) come from `server.toml` or `MUSIC_SERVER_*` environment variables; see `apps/server/server.example.toml`. Data lives in one SQLite file in the data folder. Audio files are stored in the server's library folder, not as database blobs.

---

## 2. Shared Packages — `packages/`

Contains reusable TypeScript modules shared by the desktop application, mobile application, and server.

Packages contain application logic, data definitions, and interfaces. They do not contain application screens or platform-specific user-interface code.

### `packages/shared-types/`

Contains shared TypeScript data structures and type definitions.

Examples:

- `Track`
- `Album`
- `Artist`
- `Playlist`
- `User`
- `PlaybackProgress`
- API request and response types

These definitions establish consistent data structures across applications and services.

### `packages/core/`

Contains platform-independent music-player logic and interfaces.

Responsibilities:

- Playback controller interface.
- Player state and status definitions.
- Playback events.
- Volume and repeat-mode definitions.
- Common playback abstractions.

The desktop and mobile applications provide platform-specific implementations of the playback interfaces.

### `packages/shuffle/`

Contains shuffle algorithms and shuffle-state management.

Responsibilities:

- Track randomization.
- Shuffle sequence generation.
- Shuffle history.
- Avoiding immediate track repetition.
- Rebuilding a shuffled sequence.

### `packages/queue/`

Contains playback queue management.

Responsibilities:

- Adding and removing tracks.
- Reordering queued tracks.
- Selecting the next and previous track.
- Queue history.
- Repeat modes.
- Integration with shuffle behavior.

The queue represents playback order. It does not modify the underlying order of tracks in a playlist or library.

### `packages/library/`

Contains platform-independent music library operations and data management.

Responsibilities:

- Track, album, and artist organization.
- Playlist management.
- Favorites.
- Library filtering and sorting.
- Library search.
- Library-level operations on music metadata.

Filesystem scanning and platform-specific file access are handled by the applications or media-processing components, not by this package.

### `packages/sync/`

The client-side sync logic both apps share. The app passes in its storage and a UUID function with `configureSync()`. The desktop passes `localStorage`; the phone passes SQLite key-value storage.

- `ServerUserLibraryStore`: the server's playlists and likes, with an offline copy.
- The offline outbox, which queues changes made while the server can't be reached and sends them in order on reconnect.
- `ServerEvents`: the `/api/events` WebSocket, with the token handshake and backoff.
- `reportPlayback`: reports this device's playback and records listens.
- Playlist reordering helpers.

### `packages/api-client/`

Contains the client used by applications to communicate with `apps/server`.

Responsibilities:

- HTTP request handling.
- API endpoint methods.
- Authentication headers and session handling.
- Request and response validation.
- API error handling.
- Serialization and deserialization.

The desktop and mobile applications use this package instead of maintaining separate implementations of the server API.

### Rust crates — `crates/`

Rust code shared between the desktop app's Tauri backend and the self-hosted server. Both are members of the Cargo workspace declared in the root `Cargo.toml`.

#### `crates/music-core/`

Everything about songs that isn't playback or UI:

- Scanning a music folder into tracks, with an index that skips unchanged files.
- Track ids, derived from the encoded audio so they stay the same across devices, moves and tag edits.
- Extracting and replacing embedded cover art.
- Deleting songs.
- Per-user library documents (playlists and likes).
- Online search and matching (Deezer, MusicBrainz), previews, and downloads and re-downloads through yt-dlp.
- Spotify login and reading playlists and liked songs.

It has no Tauri dependency. Long-running work reports progress through an `emit` callback, so the desktop app forwards it as Tauri events and the server can forward it over its own connection. The desktop's `src-tauri` keeps only thin command wrappers, audio playback, the visualizer tap and OS media controls.

---

## 3. Background Processing — `workers/`

Contains background processing components that perform work outside the main application request and UI flows.

### `workers/media-processor/`

Contains music-file analysis and metadata extraction functionality.

Responsibilities:

- Reading ID3 and other audio metadata tags.
- Extracting track, album, artist, and genre information.
- Reading audio duration, bitrate, and sample rate.
- Extracting embedded album artwork.
- Detecting supported audio formats.
- Transcoding or converting audio when required.

The processor can be invoked by a desktop library scanner or by server-side background jobs. It does not own the music library database or the user interface.

---

## 4. Infrastructure — `infrastructure/`

Contains configuration and supporting files used to run and maintain the project's services.

### `infrastructure/docker/`

Contains container and service deployment configuration.

Examples:

- Dockerfiles.
- Docker Compose files.
- Development service definitions.
- Production container configuration.

### `infrastructure/database/`

Contains database-specific resources.

Examples:

- SQL initialization scripts.
- Database migrations, if maintained outside `apps/server/`.
- Seed data.
- Database maintenance scripts.
- Database schema documentation.

The server keeps its data in one SQLite file in its data folder and migrates the schema itself, so nothing here is needed to run it. Desktop and mobile applications can use SQLite for local data and caching.

---

## 5. Documentation — `docs/`

Contains project documentation.

Examples:

- Architecture documentation.
- API documentation.
- Database schema documentation.
- Development environment instructions.
- Deployment instructions.
- Data model descriptions.

---

## 6. Root Configuration Files

| File | Responsibility |
|---|---|
| `Cargo.toml` | Cargo workspace for the Rust crates and the desktop's Tauri backend, with shared dependency versions and build profiles. Builds go to the root `target/`. |
| `package.json` | Root scripts and development dependencies. |
| `pnpm-workspace.yaml` | Declares the directories included in the pnpm workspace. |
| `turbo.json` | Defines task pipelines and caching behavior for Turborepo. |
| `tsconfig.base.json` | Shared TypeScript compiler configuration. |
| `.gitignore` | Lists generated files and directories excluded from Git. |
| `.npmrc` | Configures pnpm and package installation behavior. |

---

## 7. Application Architecture

The following diagram illustrates the relationship between applications, shared packages, the backend, and storage.

```mermaid
flowchart TB
    subgraph Clients["User-Facing Applications"]
        Desktop["Desktop App<br/>Tauri + React"]
        Mobile["Mobile App<br/>React Native + Expo"]
    end

    subgraph Shared["Shared TypeScript Packages"]
        Types["shared-types"]
        Core["core"]
        Queue["queue"]
        Shuffle["shuffle"]
        Library["library"]
        API["api-client"]
    end

    Server["Backend API<br/>music-server (Rust)"]

    subgraph Storage["Server Storage"]
        DB[("SQLite<br/>Metadata and Application Data")]
        Files[("Music Files<br/>Filesystem or Object Storage")]
    end

    Processor["Media Processor"]

    Desktop --> Core
    Desktop --> Queue
    Desktop --> Library
    Desktop --> API

    Mobile --> Core
    Mobile --> Queue
    Mobile --> Library
    Mobile --> API

    Queue --> Shuffle

    Core --> Types
    Queue --> Types
    Library --> Types
    API --> Types

    API <-->|HTTP| Server

    Server --> DB
    Server --> Files
    Server --> Processor

    Processor --> Files
    Processor --> DB
```

## 8. Local Playback and Server Playback

The server is optional for local playback. A desktop or mobile client can play music available on its own device without connecting to a server.

With a server, the desktop and phone show the server's songs plus any songs found only in the device's music folder. Without a server, the library comes from the music folder. When joining, both apps ask whether to copy the device's songs, playlists and likes. The choice is saved with the connection. The phone follows the desktop's sync rules in `apps/mobile/src/server/sync.ts`. When leaving, the phone can copy the library back or simply leave. The local store, `copyCollectionsOnce` and `copyCollectionsBack` are shared through `@music/sync`.

With a server:

- The song list comes from `GET /api/library`. A copy is kept on the device so the library can be browsed offline.
- Server songs get uris of the form `musicserver:<track id>.<ext>`.
- When one is played, the Tauri backend (`src-tauri/src/server_cache.rs`) downloads its file from `GET /api/tracks/{id}/file` into a local cache and plays that file. The audio engine itself only ever plays local files.
- The next few songs in the queue are downloaded ahead of time.
- The cache is limited to a size set by the user and drops the least recently played songs first.
- Covers come from `GET /api/tracks/{id}/artwork` into the same artwork cache local covers use.
- Cached songs keep playing without a connection.

Playlists, likes and the deleted-songs list are also the server's, shared by every device:

- The desktop swaps its `UserLibraryStore` for a server-backed one (`ServerUserLibraryStore` in `@music/sync`), so the UI is unchanged.
- That store keeps the last copy on the device for browsing offline. Changes made offline are queued and sent later.
- Devices pick up each other's changes when their window regains focus.

A device's own playlists and likes can be copied to the server. Playlists keep their ids, so copying twice doesn't duplicate them.

Deleting a server song moves its file to the server's trash folder. Files are kept there for the retention period and can be restored until then; the song stays on the deleted list until a device forgets it.

Track ids come from the audio itself, so the same song has the same id locally and on the server. Copied playlists and likes therefore point at the right server songs. Local songs can be uploaded to the server (`PUT /api/library/files`); audio the server already has is skipped.

The server rescans its library folder on start, when the folder setting changes, on request, and (unless turned off) when files in it change.

While connected, online search and matching (Deezer, MusicBrainz), previews, downloads, re-downloads and cover changes also run on the server, into its library:

- Downloads are named by the server's naming template.
- A limited number run at once.
- yt-dlp is installed and (optionally) kept up to date on the server.
- A newer search from a device supersedes that device's earlier one, but not other devices' searches.

Paired devices get live updates over a WebSocket at `/api/events`. A device authenticates with its first message, since browsers can't set headers on WebSockets. The updates are:

- download and re-download progress;
- finished re-downloads;
- cover changes;
- library, playlist, like and deleted-song changes.

The desktop applies these through the same code paths as its own local events (`src/server/server-events.ts`), and catches up on everything after each reconnect.

The server also runs Spotify imports (`apps/server/src/spotify_import.rs`), so they finish with every device closed:

- **Login:** a device logs in with Spotify, since that needs a browser, and hands the refresh token to the server (`POST /api/spotify/session`). The server then holds the only copy, because Spotify may change the token on refresh.
- **Placing songs:** songs already in the library go straight into their playlists (at their Spotify position) and likes (with Spotify's date).
- **Missing songs:** these are queued, matched online one at a time, downloaded, and placed when each download finishes.
- **Storage:** the queue, playlist links and positions are kept in the database, and imports carry on after a restart.

The desktop's import store mirrors the server's queue through `spotifyImport` events. Download events carry what's being downloaded, so every device shows downloads started elsewhere.

**Sync is automatic** (`apps/desktop/src/server/sync.ts`) and runs on every (re)connect:

- **Offline changes:** playlist and like changes made offline are queued (`offline-outbox.ts`) and sent in order.
- **Library copy:** if enabled when joining, this device's own playlists and likes are copied once per server. Music-folder songs the server lacks, including those downloaded while offline, are uploaded on sync.

**Offline playback:** playlists marked for download keep their songs on the device, outside the cache's size limit, so they play offline.

**Removing a server** asks each time:

- copy everything back to the device, then delete it from the server;
- delete it without copying;
- or only remove this device.

Other devices hear about a removal through a `serverRemoved` event and forget the server.

Devices also share playback through the server (`apps/server/src/playback.rs`, `apps/desktop/src/server/playback-sync.ts`):

- **Reporting:** each device in server mode reports what it plays (song, position, playing or paused, queue) when that changes, and every 30 seconds while playing. The other devices see it through `playback` events and know which devices are online through `presence` events.
- **Handoff:** a device can take over another's playback ("Play here"). It rebuilds that queue, continues from the live position, and pauses the other device.
- **Remote control:** a device can play, pause, skip or seek another online device. The server relays these as `command` events to that device only.
- **History:** a song counts as listened to after 30 seconds, or half of a shorter song. The server keeps the last 10,000 listens, shown on the Recently played page.

```mermaid
flowchart TD
    User["User Selects a Track"]
    Client["Desktop or Mobile Application"]
    Local{"Track Stored Locally?"}

    LocalPlayer["Local Playback Implementation"]

    ServerCheck{"Server Configured?"}
    Request["Request Track from Server"]
    Server["Self-Hosted Server"]
    Storage[("Server Music Storage")]

    Output["Audio Output"]
    Unavailable["Track Unavailable Offline"]

    User --> Client
    Client --> Local

    Local -->|Yes| LocalPlayer
    Local -->|No| ServerCheck

    ServerCheck -->|Yes| Request
    ServerCheck -->|No| Unavailable

    Request --> Server
    Server --> Storage
    Storage --> Server
    Server --> Request
    Request --> Output

    LocalPlayer --> Output
```

## 9. Data Storage Responsibilities

| Data | Primary Storage |
|---|---|
| Paired devices (token hashes) and pairing codes | Server SQLite |
| This device's SSH key and server token | The device's OS credential store |
| Server settings | Server SQLite |
| Server library metadata | Server SQLite |
| Server playlists and favorites | Server SQLite |
| Server playback progress and listening history | Server SQLite |
| A device's server token | The device's OS credential store |
| Actual server music files | Filesystem or object storage |
| Desktop cached library data | Local storage, such as SQLite |
| Mobile cached library data | Local storage, such as SQLite |
| Offline music downloads | Device filesystem |
| Application preferences | Platform-appropriate local storage |

---

## 10. Dependency Boundaries

- `apps/` contains application-specific code and user interfaces.
- `packages/` contains reusable, platform-independent TypeScript logic and types.
- `workers/` contains background processing code.
- `infrastructure/` contains deployment and database support configuration.
- `docs/` contains project documentation.
- Platform-specific audio and filesystem implementations remain in the relevant application.
- Shared packages communicate through defined types and interfaces rather than importing application code.
- Audio files are stored separately from the database.
- Device-specific filesystem paths are not used as cross-device track identifiers.
