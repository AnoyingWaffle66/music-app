# Self-hosted Music Player

Cross-platform music player centered on local libraries and an optional self-hosted server.

- `apps/desktop`: Tauri 2, React and TypeScript
- `apps/mobile`: React Native and Expo
- `apps/server`: Fastify API and Drizzle ORM
- `packages/*`: shared types, playback contracts, shuffle, queue, library and API client
- `workers/media-processor`: metadata and media-processing jobs
- `infrastructure`: local development services

## Commands

```powershell
pnpm dev:server
pnpm dev:desktop
pnpm dev:mobile
```

Start local PostgreSQL with `docker compose up -d`.

Audio files should live on disk or object storage, not in PostgreSQL. Do not synchronize absolute local file paths between devices. iOS builds require macOS and Xcode.
