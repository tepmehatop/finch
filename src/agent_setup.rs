//! Finch: settings agents need for Finch to see them.
//!
//! GigaCode CLI and Qwen Code tell their state only in the terminal title, and
//! only with `ui.showStatusInTitle` on (finch-core turns those titles into
//! statuses: core/crates/finch-core/src/title_status.rs). At start, Finch turns
//! it on in `~/.gigacode/settings.json` and `~/.qwen/settings.json` when the CLI
//! is installed, keeping everything else in the file. A file that isn't plain
//! JSON (comments, a typo) is left as it is.
use serde_json::{Map, Value};
use std::path::Path;

pub fn ensure_status_in_title() {
    let home = crate::mods::home();
    for dir in [".gigacode", ".qwen"] {
        let dir = home.join(dir);
        if dir.is_dir()
            && let Err(e) = turn_on(&dir.join("settings.json"))
        {
            tracing::warn!("{}: {e}", dir.display());
        }
    }
}

fn turn_on(path: &Path) -> Result<(), String> {
    let mut root: Map<String, Value> = match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Map::new(),
        Ok(text) => match serde_json::from_str(&text) {
            Ok(Value::Object(m)) => m,
            _ => return Ok(()), // not plain JSON: not ours to rewrite
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
        Err(e) => return Err(e.to_string()),
    };
    let ui = root.entry("ui").or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(ui) = ui else { return Ok(()) };
    if ui.get("showStatusInTitle") == Some(&Value::Bool(true)) {
        return Ok(());
    }
    ui.insert("showStatusInTitle".into(), Value::Bool(true));
    let text = serde_json::to_string_pretty(&Value::Object(root)).map_err(|e| e.to_string())? + "\n";
    crate::persist::write_atomic(path, text).map_err(|e| e.to_string())?;
    tracing::info!("turned on ui.showStatusInTitle in {}", path.display());
    Ok(())
}

/// Finch: what GigaCode is told about the other sessions in Finch (`hc ls`, `hc send`),
/// kept in its global instructions between our own marks (the Prompts mod keeps its block
/// apart, between `finch:instructions`). Settings › Mods › Sessions talk turns it off: the
/// block is then taken out. Written at start and whenever that switch changes.
const SESSIONS_GUIDE: &str = include_str!("../defaults/agents/gigacode-sessions.md");
/// When to write: only when the person asks (`manual`), or on its own (`auto`).
const SESSIONS_MANUAL: &str = include_str!("../defaults/agents/gigacode-sessions-manual.md");
const SESSIONS_AUTO: &str = include_str!("../defaults/agents/gigacode-sessions-auto.md");
const START: &str = "<!-- finch:sessions -->";
const END: &str = "<!-- /finch:sessions -->";

thread_local! {
    /// What was last written: None (off), or the guide text.
    static GUIDE: std::cell::RefCell<Option<Option<String>>> = const { std::cell::RefCell::new(None) };
}

/// The guide for a mode: "auto" (writes to other sessions on its own), else "manual".
pub fn sessions_guide(mode: &str) -> String {
    format!("{}\n\n{}", SESSIONS_GUIDE.trim_end(), if mode == "auto" { SESSIONS_AUTO } else { SESSIONS_MANUAL }.trim_end())
}

/// Puts the guide in (or takes it out of) every GigaCode's instructions file when the
/// switch changed since the last call. Cheap when nothing changed: called often.
pub fn sync_sessions_guide() {
    let on = crate::mods::shared("finch.mods").and_then(|m| m.get("sessions-link").and_then(Value::as_bool)) != Some(false);
    let mode = crate::mods::shared("finch.sessions.mode").and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_else(|| "manual".into());
    let want = on.then(|| sessions_guide(&mode));
    if GUIDE.with(|c| c.replace(Some(want.clone()))) == Some(want.clone()) {
        return;
    }
    let home = crate::mods::home();
    let Ok(dir) = std::fs::read_dir(&home) else { return };
    for e in dir.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !(name == ".gigacode" || name.starts_with(".gigacode-")) || !e.path().is_dir() {
            continue;
        }
        let path = e.path().join("GIGACODE.md");
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let next = with_block(&text, want.as_deref().unwrap_or(""));
        if next != text
            && let Err(err) = crate::persist::write_atomic(&path, next)
        {
            tracing::warn!("{}: {err}", path.display());
        }
    }
}

/// Finch: the task checklist (Settings › Mods › Task checklist, off unless turned on): GigaCode
/// keeps a big task's plan in `.finch/checklist.md`, and Finch shows how far it is. Its own
/// block in the same instructions files, between `finch:checklist` marks.
const CHECKLIST_GUIDE: &str = include_str!("../defaults/agents/gigacode-checklist.md");
const CHECKLIST_START: &str = "<!-- finch:checklist -->";
const CHECKLIST_END: &str = "<!-- /finch:checklist -->";

thread_local! {
    static CHECKLIST: std::cell::RefCell<Option<bool>> = const { std::cell::RefCell::new(None) };
}

/// Puts the checklist guide in (or takes it out) when its switch changed since the last call.
pub fn sync_checklist_guide() {
    let on = crate::mods::shared("finch.mods").and_then(|m| m.get("checklist").and_then(Value::as_bool)) == Some(true);
    if CHECKLIST.with(|c| c.replace(Some(on))) == Some(on) {
        return;
    }
    let want = if on { CHECKLIST_GUIDE } else { "" };
    for path in instruction_files() {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let next = with_marked_block(&text, want, CHECKLIST_START, CHECKLIST_END);
        if next != text
            && let Err(err) = crate::persist::write_atomic(&path, next)
        {
            tracing::warn!("{}: {err}", path.display());
        }
    }
}

/// Every GigaCode's global instructions file (`~/.gigacode*/GIGACODE.md`).
fn instruction_files() -> Vec<std::path::PathBuf> {
    let Ok(dir) = std::fs::read_dir(crate::mods::home()) else { return Vec::new() };
    dir.flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            (name == ".gigacode" || name.starts_with(".gigacode-")) && e.path().is_dir()
        })
        .map(|e| e.path().join("GIGACODE.md"))
        .collect()
}

/// `text` with our block replaced by `block` (added at the end, or removed when empty).
fn with_block(text: &str, block: &str) -> String {
    with_marked_block(text, block, START, END)
}

fn with_marked_block(text: &str, block: &str, start: &str, end: &str) -> String {
    let body = if block.trim().is_empty() { String::new() } else { format!("{start}\n{}\n{end}", block.trim()) };
    if let (Some(a), Some(b)) = (text.find(start), text.find(end))
        && b > a
    {
        let out = format!("{}{}{}", &text[..a], body, &text[b + end.len()..]);
        let mut out = out.replace("\n\n\n", "\n\n");
        if body.is_empty() {
            out = out.trim_end().to_owned();
            if !out.is_empty() {
                out.push('\n');
            }
        }
        return out;
    }
    if body.is_empty() {
        return text.to_owned();
    }
    if text.trim().is_empty() { format!("{body}\n") } else { format!("{}\n\n{body}\n", text.trim_end()) }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_guide_says_when_to_write_by_mode() {
        let auto = super::sessions_guide("auto");
        let manual = super::sessions_guide("manual");
        assert!(auto.contains("без просьбы пользователя") && !auto.contains("Без такой просьбы"));
        assert!(manual.contains("Без такой просьбы") && !manual.contains("без просьбы пользователя"));
        assert!(auto.contains("hc ls --table") && manual.contains("не найдена"));
    }

    #[test]
    fn the_sessions_guide_goes_in_and_out_without_touching_the_rest() {
        let mine = "# Мои правила\n\nПиши тесты.\n";
        let with = super::with_block(mine, "hc ls");
        assert!(with.starts_with(mine.trim_end()) && with.contains("<!-- finch:sessions -->\nhc ls\n<!-- /finch:sessions -->"));
        // Again: replaced, not added twice.
        let again = super::with_block(&with, "hc ls --table");
        assert_eq!(again.matches("finch:sessions -->").count(), 2);
        assert!(again.contains("hc ls --table"));
        // Off: only ours goes.
        assert_eq!(super::with_block(&again, ""), mine);
        assert_eq!(super::with_block("", "x"), "<!-- finch:sessions -->\nx\n<!-- /finch:sessions -->\n");
    }

    #[test]
    fn the_checklist_block_lives_beside_the_sessions_one() {
        let both = super::with_marked_block(&super::with_block("# Мои\n", "hc ls"), "чек-лист", super::CHECKLIST_START, super::CHECKLIST_END);
        assert!(both.contains("<!-- finch:sessions -->") && both.contains("<!-- finch:checklist -->\nчек-лист\n<!-- /finch:checklist -->"));
        let off = super::with_marked_block(&both, "", super::CHECKLIST_START, super::CHECKLIST_END);
        assert!(!off.contains("finch:checklist") && off.contains("<!-- finch:sessions -->\nhc ls"));
        assert!(super::CHECKLIST_GUIDE.contains(".finch/checklist.md"));
    }

    #[test]
    fn turns_it_on_and_keeps_the_rest() {
        let dir = std::env::temp_dir().join(format!("finch-agent-setup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, r#"{"model": {"name": "x"}, "ui": {"theme": "dark"}}"#).unwrap();
        super::turn_on(&path).unwrap();
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["ui"]["showStatusInTitle"], true);
        assert_eq!(v["ui"]["theme"], "dark");
        assert_eq!(v["model"]["name"], "x");
        // Comments: left alone.
        std::fs::write(&path, "{ // mine\n}").unwrap();
        super::turn_on(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ // mine\n}");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
