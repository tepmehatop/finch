//! Finch: a core left running by the previous package. Finch is updated by replacing its
//! files while the core keeps the terminals alive, so after an update the window would talk
//! to the old core (and miss what the new one does: the project guard, recovery fixes) until
//! the computer restarts. At start the app compares the package the running core shipped in
//! (`package` in its hello, `FINCH_PACKAGE` at build time) with its own, and when the core is
//! the one shipped beside the app and comes from another package, restarts it: terminals
//! stay (`server.restart` hands them over), and the next `hc connect` starts the new core.
//!
//! Settings › Mods › "Restart an old core after an update" turns it off (`core-refresh`).

use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// This app's package, or None for a build made without `scripts/finch-package`.
pub fn ours() -> Option<&'static str> {
    option_env!("FINCH_PACKAGE").filter(|p| !p.is_empty())
}

/// Whether to restart a core that said `hello`: only with a package of our own, a core from
/// another package (or one too old to say), and only the core shipped beside this app (a
/// core someone installed themselves is theirs to update).
pub fn stale(hello: &Value, ours: Option<&str>, bundled: bool) -> bool {
    let Some(ours) = ours else { return false };
    bundled && hello.get("package").and_then(Value::as_str) != Some(ours)
}

/// Whether the core at `bin` is the one shipped beside the app.
pub fn is_bundled(bin: &Path) -> bool {
    let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    crate::edition::bundled_core_dir().is_some_and(|dir| canon(bin).parent() == Some(canon(&dir).as_path()))
}

fn turned_on() -> bool {
    crate::mods::shared("finch.mods").and_then(|m| m.get("core-refresh").and_then(Value::as_bool)) != Some(false)
}

/// The core to use: `core` itself, or after restarting it, the new one. When the restart is
/// refused, the old core keeps serving; an error only when no core answers afterwards.
pub fn refresh(core: Arc<crate::hc::Core>) -> anyhow::Result<Arc<crate::hc::Core>> {
    if !turned_on() || !stale(&core.hello, ours(), is_bundled(&crate::core_bin::path())) {
        return Ok(core);
    }
    let had = core.hello.get("package").and_then(Value::as_str).unwrap_or("before 0.9.0-beta.3").to_owned();
    tracing::info!("the running core comes from another Finch package ({had}); restarting it, terminals stay");
    if let Err(e) = core.call("server.restart", serde_json::json!({})) {
        tracing::warn!("core restart refused: {e:?}");
        return Ok(core);
    }
    drop(core);
    // The old core hands its terminals over and exits; `hc connect` then starts ours.
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last = None;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(300));
        match crate::hc::Core::connect() {
            Ok(next) if next.hello.get("package").and_then(Value::as_str) == ours() => {
                tracing::info!("the core now comes from this package");
                return Ok(next);
            }
            Ok(next) => last = Some(next),
            Err(e) => tracing::debug!("waiting for the new core: {e:#}"),
        }
    }
    tracing::warn!("the core didn't come back from this package in time; using what answers");
    match last {
        Some(core) => Ok(core),
        None => crate::hc::Core::connect(),
    }
}

#[cfg(test)]
mod tests {
    use super::stale;
    use serde_json::json;

    #[test]
    fn only_a_shipped_core_from_another_package_is_restarted() {
        let ours = Some("0.9.0-beta.3+abc-closed-beta");
        // From before the stamp (0.9.0-beta.2 and older): restarted.
        assert!(stale(&json!({"version": "0.1.22"}), ours, true));
        assert!(stale(&json!({"package": "0.9.0-beta.2+def-closed-beta"}), ours, true));
        assert!(!stale(&json!({"package": "0.9.0-beta.3+abc-closed-beta"}), ours, true));
        // A core someone installed: theirs.
        assert!(!stale(&json!({"version": "0.1.22"}), ours, false));
        // A development build (no stamp): never.
        assert!(!stale(&json!({"version": "0.1.22"}), None, true));
    }
}
