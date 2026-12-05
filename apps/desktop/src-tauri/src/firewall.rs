//! Windows Firewall and peer sync.
//!
//! The first time the peer node listens, Windows asks whether this app may
//! use the network, ticking only "Private networks" by default. Answered
//! that way it saves rules that *block* the app on public networks (which
//! is what Windows calls most home Wi-Fi it hasn't been told is private),
//! and it never asks again: the person's other devices can't find or reach
//! this computer. `status` spots that (reading rules needs no admin);
//! `allow` swaps those rules for one allowing this app on every network,
//! after Windows' own admin prompt.
//!
//! Elsewhere there is nothing to check: `status` says so.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirewallStatus {
    /// Other devices can't reach this app on one of the networks it's on.
    pub blocked: bool,
    /// One of those networks is set as public.
    pub public_network: bool,
}

#[cfg(windows)]
mod imp {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    use base64::Engine;

    use super::FirewallStatus;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const RULE_NAME: &str = "Music Player (Sync devices)";

    /// `text` as a single-quoted PowerShell string.
    fn quoted(text: &str) -> String {
        format!("'{}'", text.replace('\'', "''"))
    }

    fn encoded(script: &str) -> String {
        let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        base64::engine::general_purpose::STANDARD.encode(utf16)
    }

    fn exe() -> Result<String, String> {
        std::env::current_exe()
            .map(|path| path.to_string_lossy().into_owned())
            .map_err(|error| format!("Couldn't find this app's program file: {error}"))
    }

    /// Runs `script` in a hidden PowerShell; its output.
    fn powershell(script: &str) -> Result<String, String> {
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded(script)])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|error| format!("Couldn't run PowerShell: {error}"))?;

        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    }

    pub fn status() -> Result<Option<FirewallStatus>, String> {
        // For each network type this computer is on now (a bit each:
        // 1 domain, 2 private, 4 public) with the firewall on: once Windows
        // has rules for the app, it's reachable there only if an allow rule
        // covers it and no block rule does (blocks win).
        let script = format!(
            r#"
$ErrorActionPreference = 'Stop'
$exe = {exe}
$policy = New-Object -ComObject HNetCfg.FwPolicy2
$current = $policy.CurrentProfileTypes
$rules = @($policy.Rules | Where-Object {{ $_.Enabled -and $_.Direction -eq 1 -and $_.ApplicationName -and ($_.ApplicationName -ieq $exe) }})
$blocked = $false
foreach ($bit in 1, 2, 4) {{
    if (($current -band $bit) -eq 0 -or -not $policy.FirewallEnabled($bit)) {{ continue }}
    if ($rules.Count -eq 0) {{ continue }}
    $block = @($rules | Where-Object {{ $_.Action -eq 0 -and ($_.Profiles -band $bit) }}).Count -gt 0
    $allow = @($rules | Where-Object {{ $_.Action -eq 1 -and ($_.Profiles -band $bit) }}).Count -gt 0
    if ($block -or -not $allow) {{ $blocked = $true }}
}}
"$blocked;$(($current -band 4) -ne 0)"
"#,
            exe = quoted(&exe()?)
        );

        let output = powershell(&script)?;
        let mut parts = output.split(';').map(|part| part.trim().eq_ignore_ascii_case("true"));
        let blocked = parts.next().unwrap_or(false);
        let public_network = parts.next().unwrap_or(false);
        Ok(Some(FirewallStatus { blocked, public_network }))
    }

    pub fn allow() -> Result<(), String> {
        let exe = quoted(&exe()?);
        let rule = quoted(RULE_NAME);
        // Run as admin: drops this app's inbound block rules (only this
        // program's) and allows it on every network type.
        let elevated = format!(
            r#"
$ErrorActionPreference = 'Stop'
$exe = {exe}
Get-NetFirewallApplicationFilter | Where-Object {{ $_.Program -ieq $exe }} | Get-NetFirewallRule |
    Where-Object {{ $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' }} | Remove-NetFirewallRule
Get-NetFirewallRule -DisplayName {rule} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName {rule} -Description 'Lets your other devices sync with Music Player.' -Direction Inbound -Program $exe -Action Allow -Profile Any | Out-Null
"#
        );
        // Asks Windows for admin rights (its own prompt), and waits.
        let launcher = format!(
            r#"
$ErrorActionPreference = 'Stop'
try {{
    $process = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-NonInteractive', '-EncodedCommand', {script}
}} catch {{
    Write-Error 'cancelled'
    exit 2
}}
exit $process.ExitCode
"#,
            script = quoted(&encoded(&elevated))
        );

        match powershell(&launcher) {
            Ok(_) => Ok(()),
            Err(error) if error.contains("cancelled") => Err("Windows didn't get permission, so nothing changed.".into()),
            Err(error) => Err(format!("Couldn't change the firewall: {error}")),
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::FirewallStatus;

    pub fn status() -> Result<Option<FirewallStatus>, String> {
        Ok(None)
    }

    pub fn allow() -> Result<(), String> {
        Err("There's nothing to change here.".into())
    }
}

/// Whether Windows Firewall keeps other devices from reaching this app;
/// `null` where there's nothing to check.
#[tauri::command]
pub async fn peer_firewall_status() -> Result<Option<FirewallStatus>, String> {
    tauri::async_runtime::spawn_blocking(imp::status)
        .await
        .map_err(|error| error.to_string())?
}

/// Lets other devices reach this app on every network (Windows asks for admin rights).
#[tauri::command]
pub async fn peer_firewall_allow() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(imp::allow)
        .await
        .map_err(|error| error.to_string())?
}
