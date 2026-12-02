# Self-hosted Music Player

Cross-platform music player centered on local libraries and an optional self-hosted server.

## Commands

```powershell
pnpm dev:server
pnpm dev:desktop
pnpm dev:mobile
```

`pnpm dev:server` runs the self-hosted server (`apps/server`) with
`apps/server/server.dev.toml`; it keeps its SQLite database in
`apps/server/dev-data/`. On first start it prints a pairing code: enter it in
the app under Settings > Server.

To run the server for real, build it with `cargo build --release -p music-server`,
copy `apps/server/server.example.toml` to `server.toml` next to the binary, and
start `music-server`.
