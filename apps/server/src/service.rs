//! Running the server in the background on Linux, under the user's own
//! account: `music-server service install|start|stop|status|uninstall`.
//!
//! The app installs the server over SSH and calls these, so everything
//! about the host's service manager lives here. A `systemd --user` unit is
//! used when the user has a systemd session (with lingering, so it keeps
//! running after logout, when the host allows it). Otherwise the server runs
//! as a detached process with a pid file, restarted at boot by a crontab line.

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde::Serialize;

const UNIT_NAME: &str = "music-server.service";
/// Marks our crontab line, so we only ever touch that one.
const CRON_MARKER: &str = "# music-server";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Manager {
    Systemd,
    Process,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub manager: Option<Manager>,
    pub running: bool,
    pub version: &'static str,
    /// Systemd only: keeps running after the user logs out.
    pub lingering: Option<bool>,
}

/// What the service runs: this program, with this config.
pub struct Paths {
    pub exe: PathBuf,
    pub config: PathBuf,
}

impl Paths {
    pub fn new(config: &Path) -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|error| format!("Can't find this program: {}", error))?;
        let config = std::path::absolute(config).map_err(|error| error.to_string())?;
        Ok(Self { exe, config })
    }

    fn folder(&self) -> PathBuf {
        self.config.parent().map(Path::to_path_buf).unwrap_or_default()
    }

    fn pid_file(&self) -> PathBuf {
        self.folder().join("server.pid")
    }

    fn log_file(&self) -> PathBuf {
        self.folder().join("server.log")
    }
}

/// The systemd unit that runs the server.
pub fn unit_text(paths: &Paths) -> String {
    format!(
        "[Unit]\n\
         Description=Music server (music app)\n\
         After=network-online.target\n\
         \n\
         [Service]\n\
         ExecStart=\"{}\" serve --config \"{}\"\n\
         Restart=on-failure\n\
         RestartSec=5\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n",
        paths.exe.display(),
        paths.config.display()
    )
}

/// `crontab` with our boot line added (replacing an older one).
pub fn crontab_with(current: &str, paths: &Paths) -> String {
    let mut lines: Vec<&str> = current.lines().filter(|line| !line.contains(CRON_MARKER)).collect();
    let ours = format!(
        "@reboot \"{}\" service start --config \"{}\" {}",
        paths.exe.display(),
        paths.config.display(),
        CRON_MARKER
    );
    lines.push(&ours);
    lines.join("\n") + "\n"
}

/// `crontab` without our line.
pub fn crontab_without(current: &str) -> String {
    let lines: Vec<&str> = current.lines().filter(|line| !line.contains(CRON_MARKER)).collect();
    if lines.is_empty() { String::new() } else { lines.join("\n") + "\n" }
}

/// This process's user id, from `/proc` (Linux only).
fn current_uid() -> Option<u32> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("Uid:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

/// Points `command` at this user's systemd when the shell didn't say where
/// it is. Sessions started with `su`, `sudo -u` or some SSH setups leave out
/// `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`; `systemctl --user` then
/// fails with "Failed to connect to bus" although the user's systemd runs.
fn with_user_bus(command: &mut Command) {
    if !cfg!(target_os = "linux") {
        return;
    }

    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|dir| dir.join("bus").exists())
        .or_else(|| current_uid().map(|uid| PathBuf::from(format!("/run/user/{}", uid))));

    let Some(runtime) = runtime else { return };

    command.env("XDG_RUNTIME_DIR", &runtime);

    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() && runtime.join("bus").exists() {
        command.env("DBUS_SESSION_BUS_ADDRESS", format!("unix:path={}", runtime.join("bus").display()));
    }
}

fn run(program: &str, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(program);

    if program == "systemctl" || program == "loginctl" {
        with_user_bus(&mut command);
    }

    let output = command
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("Couldn't run {}: {}", program, error))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!("{} {} failed: {}", program, args.join(" "), String::from_utf8_lossy(&output.stderr).trim()))
    }
}

fn unit_path() -> Option<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(config.join("systemd").join("user").join(UNIT_NAME))
}

/// Whether this user can run a systemd user unit.
fn systemd_available() -> bool {
    cfg!(target_os = "linux") && run("systemctl", &["--user", "show-environment"]).is_ok()
}

fn installed_manager() -> Option<Manager> {
    if unit_path().is_some_and(|path| path.is_file()) {
        Some(Manager::Systemd)
    } else if run("crontab", &["-l"]).is_ok_and(|cron| cron.contains(CRON_MARKER)) {
        Some(Manager::Process)
    } else {
        None
    }
}

fn read_pid(paths: &Paths) -> Option<u32> {
    std::fs::read_to_string(paths.pid_file()).ok()?.trim().parse().ok()
}

fn process_running(pid: u32) -> bool {
    Path::new(&format!("/proc/{}", pid)).exists()
}

fn start_process(paths: &Paths) -> Result<(), String> {
    if read_pid(paths).is_some_and(process_running) {
        return Ok(());
    }

    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(paths.log_file())
        .map_err(|error| format!("Couldn't open the log: {}", error))?;
    let log_err = log.try_clone().map_err(|error| error.to_string())?;

    // setsid: its own session, so it outlives the SSH session that started it.
    let child = Command::new("setsid")
        .arg(&paths.exe)
        .args(["serve", "--config"])
        .arg(&paths.config)
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(log_err)
        .spawn()
        .map_err(|error| format!("Couldn't start the server: {}", error))?;

    std::fs::write(paths.pid_file(), child.id().to_string()).map_err(|error| error.to_string())
}

fn stop_process(paths: &Paths) {
    if let Some(pid) = read_pid(paths) {
        // setsid makes the server its own process group leader: stop the group.
        let _ = run("kill", &["--", &format!("-{}", pid)]);
        let _ = run("kill", &[&pid.to_string()]);
    }
    let _ = std::fs::remove_file(paths.pid_file());
}

/// Installs the server to start at boot (or login) and starts it.
pub fn install(paths: &Paths) -> Result<Status, String> {
    if !cfg!(target_os = "linux") {
        return Err("Installing as a service is only supported on Linux.".into());
    }

    if systemd_available() {
        let unit = unit_path().ok_or("Can't find the home folder")?;
        std::fs::create_dir_all(unit.parent().unwrap_or(&unit)).map_err(|error| error.to_string())?;
        std::fs::write(&unit, unit_text(paths)).map_err(|error| error.to_string())?;
        run("systemctl", &["--user", "daemon-reload"])?;
        run("systemctl", &["--user", "enable", UNIT_NAME])?;
        run("systemctl", &["--user", "restart", UNIT_NAME])?;

        // Keeps it running after logout; some hosts don't allow it.
        if let Ok(user) = std::env::var("USER") {
            let _ = run("loginctl", &["enable-linger", &user]);
        }
    } else {
        let current = run("crontab", &["-l"]).unwrap_or_default();
        let updated = crontab_with(&current, paths);
        write_crontab(&updated)?;
        stop_process(paths);
        start_process(paths)?;
    }

    Ok(status(paths))
}

fn write_crontab(contents: &str) -> Result<(), String> {
    use std::io::Write;

    let mut child = Command::new("crontab")
        .arg("-")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Couldn't run crontab: {}", error))?;
    child
        .stdin
        .take()
        .ok_or("crontab has no input")?
        .write_all(contents.as_bytes())
        .map_err(|error| error.to_string())?;

    if child.wait().map_err(|error| error.to_string())?.success() {
        Ok(())
    } else {
        Err("crontab refused the change".into())
    }
}

pub fn start(paths: &Paths) -> Result<Status, String> {
    match installed_manager() {
        Some(Manager::Systemd) => {
            run("systemctl", &["--user", "start", UNIT_NAME])?;
        }
        Some(Manager::Process) | None => start_process(paths)?,
    }
    Ok(status(paths))
}

pub fn stop(paths: &Paths) -> Result<Status, String> {
    match installed_manager() {
        Some(Manager::Systemd) => {
            run("systemctl", &["--user", "stop", UNIT_NAME])?;
        }
        _ => stop_process(paths),
    }
    Ok(status(paths))
}

/// Stops the server and removes everything that starts it.
pub fn uninstall(paths: &Paths) -> Result<Status, String> {
    let _ = stop(paths);

    if let Some(unit) = unit_path().filter(|unit| unit.is_file()) {
        let _ = run("systemctl", &["--user", "disable", UNIT_NAME]);
        let _ = std::fs::remove_file(unit);
        let _ = run("systemctl", &["--user", "daemon-reload"]);
    }

    if let Ok(current) = run("crontab", &["-l"]) {
        if current.contains(CRON_MARKER) {
            write_crontab(&crontab_without(&current))?;
        }
    }

    stop_process(paths);
    Ok(status(paths))
}

pub fn status(paths: &Paths) -> Status {
    let manager = installed_manager();

    let running = match manager {
        Some(Manager::Systemd) => run("systemctl", &["--user", "is-active", UNIT_NAME]).is_ok(),
        _ => read_pid(paths).is_some_and(process_running),
    };

    let lingering = (manager == Some(Manager::Systemd)).then(|| {
        std::env::var("USER")
            .ok()
            .and_then(|user| run("loginctl", &["show-user", &user, "--property=Linger"]).ok())
            .is_some_and(|out| out.trim() == "Linger=yes")
    });

    Status { manager, running, version: env!("CARGO_PKG_VERSION"), lingering }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths() -> Paths {
        Paths { exe: PathBuf::from("/home/u/.music-server/bin/music-server"), config: PathBuf::from("/home/u/.music-server/server.toml") }
    }

    #[test]
    fn the_unit_runs_this_program_with_this_config() {
        let unit = unit_text(&paths());
        assert!(unit.contains("ExecStart=\"/home/u/.music-server/bin/music-server\" serve --config \"/home/u/.music-server/server.toml\""));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(unit.contains("Restart=on-failure"));
    }

    #[test]
    fn crontab_edits_only_touch_our_line() {
        let theirs = "0 * * * * backup.sh\n";

        let with = crontab_with(theirs, &paths());
        assert!(with.starts_with("0 * * * * backup.sh\n"));
        assert_eq!(with.matches(CRON_MARKER).count(), 1);

        // Installing again replaces our line instead of adding another.
        let again = crontab_with(&with, &paths());
        assert_eq!(again.matches(CRON_MARKER).count(), 1);

        assert_eq!(crontab_without(&again), theirs);
        assert_eq!(crontab_without(&crontab_with("", &paths())), "");
    }
}
