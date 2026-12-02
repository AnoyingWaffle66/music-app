use std::{fs, path::Path};

use uuid::Uuid;

/// Writes `bytes` to `path` via a uniquely named temporary file and a rename,
/// so a crash or a concurrent reader never sees a truncated file. Creates the
/// parent directory if needed.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let temp_path = path.with_extension(format!("{}.tmp", Uuid::new_v4()));

    fs::write(&temp_path, bytes).map_err(|error| error.to_string())?;

    fs::rename(&temp_path, path).map_err(|error| {
        let _ = fs::remove_file(&temp_path);
        error.to_string()
    })
}
