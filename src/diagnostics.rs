//! Locate the same per-session directory as finch-core, even across app homes.
//! A private flag lets a running core see changes after the window closes.
use crate::session_log::{self, FLAG, LOG};
use serde_json::{Value, json};
use std::{fs, io, path::PathBuf};

fn dir() -> Option<PathBuf> {
    let name = std::env::var("HC_SESSION").unwrap_or_default();
    let name = name.trim();
    let name = if name.is_empty() { "default" } else { name };
    if matches!(name, "." | "..") || name.contains(['/', '\\', ':']) {
        return None;
    }
    let base = std::env::var_os("XDG_STATE_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::mods::home().join(".local/state"));
    Some(base.join("finch-core").join(name))
}

pub fn start() {
    if let Some(path) = dir() {
        session_log::init(path, "window");
        environment("window.start");
    }
}

pub fn environment(event: &'static str) {
    // A reset of Linux uptime distinguishes a system reboot from a new window.
    #[cfg(target_os = "linux")]
    let uptime = fs::read_to_string("/proc/uptime").ok().and_then(|v| {
        v.split_whitespace()
            .next()?
            .split('.')
            .next()?
            .parse::<u64>()
            .ok()
    });
    #[cfg(not(target_os = "linux"))]
    let uptime: Option<u64> = None;
    session_log::event(
        event,
        json!({
            "version":env!("CARGO_PKG_VERSION"), "package":crate::core_refresh::ours(),
            "uptime_s":uptime, "os":std::env::consts::OS, "arch":std::env::consts::ARCH,
            "wayland":std::env::var_os("WAYLAND_DISPLAY").is_some(),
            "x11":std::env::var_os("DISPLAY").is_some(),
            "shell_set":std::env::var_os("SHELL").is_some_and(|s| !s.is_empty())
        }),
    );
}

pub fn status() -> Value {
    let Some(dir) = dir() else { return Value::Null };
    let path = dir.join(LOG);
    json!({"enabled":dir.join(FLAG).is_file(), "exists":path.is_file(),"path":path})
}

pub fn configure(enabled: bool) -> io::Result<()> {
    let dir = dir().ok_or(io::ErrorKind::InvalidInput)?;
    let flag = dir.join(FLAG);
    if enabled {
        // State directories are private and already created by the connected core.
        session_log::private(&dir.join(LOG), true)?;
        session_log::private(&flag, true)?.sync_all()?;
        environment("logging.enabled");
    } else if flag.exists() {
        session_log::event("logging.disabled", json!({}));
        session_log::flush();
        let file = session_log::private(&flag, false)?;
        file.try_lock().map_err(io::Error::from)?;
        fs::remove_file(flag)?;
    }
    Ok(())
}

pub fn terminal(address: &str) -> Option<u32> {
    address.strip_prefix('t')?.parse().ok()
}
