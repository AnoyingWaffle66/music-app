The server keeps its data in SQLite: one file, `music-server.db`, in the
server's data folder (`data_dir` in `server.toml`, see
`apps/server/server.example.toml`). There is no database server to run.

Back up the data folder to back up the server. The schema is created and
migrated by the server itself (`apps/server/src/db.rs`).
