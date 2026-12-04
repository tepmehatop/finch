//! Finch: project guard. A project asks (`<root>/.finch/guard.json`) for GigaCode hooks
//! that only its own sessions get; a person turns that on in Finch. Each new terminal in
//! a guarded project gets environment variables pointing GigaCode at a system settings
//! file built from a snapshot the person approved, so the model editing the project's
//! files changes nothing until a person approves the new version. See
//! `docs/project-guard.md` in the Finch repository.

use crate::paths::Paths;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const MANIFEST: &str = ".finch/guard.json";
/// The label each terminal gets: `on:<id>`, `off:<id>`, `pending:<id>`, `error:<id>`.
pub const LABEL: &str = "finch.guard";
/// Set (to the time, ms) on a guarded terminal when its built settings changed outside Finch.
pub const TAMPERED: &str = "finch.guard.tampered";
const MAX_FILE: u64 = 4 * 1024 * 1024;
const MAX_FILES: usize = 500;

/// What a guarded terminal was started with (kept in its record).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, PartialEq, Default)]
pub struct GuardMark {
    pub id: String,
    pub root: String,
    /// The approved version it runs (`sha256:…`).
    pub hash: String,
    /// "manual": Finch never answers GigaCode's questions in it by a rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<String>,
    /// "block": other terminals may not type commands into it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_commands: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_command_regex: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, PartialEq)]
pub struct FinchOptions {
    #[serde(default)]
    pub permissions: Option<String>,
    #[serde(default)]
    pub peer_commands: Option<String>,
    #[serde(default)]
    pub peer_command_regex: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Manifest {
    pub version: u32,
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub settings: String,
    #[serde(default)]
    pub settings_env: Vec<String>,
    #[serde(default)]
    pub base_settings: Vec<String>,
    #[serde(default)]
    pub pin: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub check: Vec<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub finch: FinchOptions,
}

/// The person's decisions, `<app home>/guard.json`. Only Finch writes it.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Registry {
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub projects: BTreeMap<String, Entry>,
}

impl Default for Registry {
    fn default() -> Self {
        Registry { enabled: true, projects: BTreeMap::new() }
    }
}

fn yes() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Entry {
    pub id: String,
    /// "on" or "off".
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Injection {
    pub project: String,
    pub id: String,
    pub hash: String,
    pub env: BTreeMap<String, String>,
    pub settings: PathBuf,
    pub finch: FinchOptions,
}

impl Injection {
    pub fn mark(&self) -> GuardMark {
        GuardMark {
            id: self.id.clone(),
            root: self.project.clone(),
            hash: self.hash.clone(),
            permissions: self.finch.permissions.clone(),
            peer_commands: self.finch.peer_commands.clone(),
            peer_command_regex: self.finch.peer_command_regex.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    None,
    Pending { root: String, id: String, hash: String },
    Off { root: String, id: String, required: bool },
    On(Injection),
    /// Guarded with the approved version; the project now has another one.
    Changed { injection: Injection, new_hash: Option<String> },
    Error { root: String, id: String, message: String },
}

impl Status {
    /// The variables a terminal gets (none unless guarded).
    pub fn env(&self) -> Option<&BTreeMap<String, String>> {
        match self {
            Status::On(i) | Status::Changed { injection: i, .. } => Some(&i.env),
            _ => None,
        }
    }

    pub fn mark(&self) -> Option<GuardMark> {
        match self {
            Status::On(i) | Status::Changed { injection: i, .. } => Some(i.mark()),
            _ => None,
        }
    }

    /// The `finch.guard` label, if the folder is in a project with a manifest.
    pub fn label(&self) -> Option<String> {
        match self {
            Status::None => None,
            Status::Pending { id, .. } => Some(format!("pending:{id}")),
            Status::Off { id, .. } => Some(format!("off:{id}")),
            Status::On(i) | Status::Changed { injection: i, .. } => Some(format!("on:{}", i.id)),
            Status::Error { id, .. } => Some(format!("error:{id}")),
        }
    }
}

/// `$FINCH_APP_HOME`, else `$XDG_CONFIG_HOME/finch`, else `~/.config/finch`: the app's folder.
pub fn registry_path() -> PathBuf {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let home = env("HOME").or_else(|| env("USERPROFILE")).unwrap_or_else(|| "/".into());
    env("FINCH_APP_HOME").unwrap_or_else(|| env("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config")).join("finch")).join("guard.json")
}

pub fn read_registry(path: &Path) -> Result<Registry, String> {
    crate::paths::read_state(path).map_err(|e| format!("guard registry: {e}"))
}

fn write_registry(path: &Path, reg: &Registry) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(reg).map_err(|e| e.to_string())?;
    crate::paths::write_atomic(path, &bytes).map_err(|e| format!("guard registry: {e}"))
}

fn guard_dir(paths: &Paths) -> PathBuf {
    paths.state.join("guard")
}

/// The project a folder is in: the nearest folder, from it up, with `.finch/guard.json`.
pub fn find_root(cwd: &str) -> Option<PathBuf> {
    let start = std::fs::canonicalize(cwd).ok()?;
    start.ancestors().find(|dir| dir.join(MANIFEST).is_file()).map(Path::to_path_buf)
}

fn canonical(root: &str) -> Result<PathBuf, String> {
    std::fs::canonicalize(root).map_err(|e| format!("{root}: {e}"))
}

/// A manifest as written; version and shape checked.
pub fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let path = dir.join(MANIFEST);
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let raw: Value = serde_json::from_str(&text).map_err(|e| format!("{MANIFEST}: {e}"))?;
    if raw.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(format!("{MANIFEST}: version {} is not supported (only 1)", raw.get("version").unwrap_or(&Value::Null)));
    }
    let m: Manifest = serde_json::from_value(raw).map_err(|e| format!("{MANIFEST}: {e}"))?;
    if m.id.is_empty() || !m.id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) || m.id.starts_with('.') {
        return Err(format!("{MANIFEST}: id {:?} must be letters, digits, - _ .", m.id));
    }
    if m.settings_env.is_empty() {
        return Err(format!("{MANIFEST}: settings_env names no variable"));
    }
    if m.pin.is_empty() {
        return Err(format!("{MANIFEST}: pin is empty"));
    }
    for name in m.settings_env.iter().chain(m.env.keys()) {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(format!("{MANIFEST}: {name:?} is not a variable name"));
        }
    }
    if let Some(re) = &m.finch.peer_command_regex {
        crate::guard::Pattern::new(re).map_err(|e| format!("{MANIFEST}: peer_command_regex: {e}"))?;
    }
    relative(&m.settings)?;
    Ok(m)
}

fn relative(p: &str) -> Result<(), String> {
    let path = Path::new(p);
    if p.is_empty() || path.is_absolute() || path.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(format!("{p:?} must be a path inside the project"));
    }
    Ok(())
}

// ── Pinned files and the version hash ─────────────────────────────────────────

/// `*` and `?` within a path segment, `**` for any number of segments.
pub fn glob(pattern: &str, path: &str) -> bool {
    fn segs<'a>(p: &[&'a str], s: &[&'a str]) -> bool {
        match p.first() {
            None => s.is_empty(),
            Some(&"**") => (0..=s.len()).any(|i| segs(&p[1..], &s[i..])),
            Some(first) => !s.is_empty() && seg(first.as_bytes(), s[0].as_bytes()) && segs(&p[1..], &s[1..]),
        }
    }
    fn seg(p: &[u8], s: &[u8]) -> bool {
        match p.first() {
            None => s.is_empty(),
            Some(b'*') => (0..=s.len()).any(|i| seg(&p[1..], &s[i..])),
            Some(b'?') => !s.is_empty() && seg(&p[1..], &s[1..]),
            Some(c) => s.first() == Some(c) && seg(&p[1..], &s[1..]),
        }
    }
    let p: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let s: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    segs(&p, &s)
}

/// The files `pin` names under `dir`, by path from `dir` ('/'-separated), with their bytes.
pub fn pinned(dir: &Path, m: &Manifest) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let mut files = BTreeMap::new();
    for pattern in &m.pin {
        relative(pattern)?;
        let wild = |s: &str| s.contains(['*', '?']);
        let fixed: Vec<&str> = pattern.split('/').take_while(|s| !wild(s)).collect();
        let base = dir.join(fixed.join("/"));
        if fixed.len() == pattern.split('/').count() {
            let meta = std::fs::symlink_metadata(&base).map_err(|_| format!("pinned file {pattern} is missing"))?;
            if !meta.is_file() {
                return Err(format!("pinned {pattern} is not a plain file"));
            }
            files.insert(fixed.join("/"), read_small(&base)?);
            continue;
        }
        walk(&base, &fixed.join("/"), &mut |rel, path| {
            if glob(pattern, rel) {
                files.insert(rel.to_owned(), read_small(path)?);
                if files.len() > MAX_FILES {
                    return Err(format!("pin names more than {MAX_FILES} files"));
                }
            }
            Ok(())
        })?;
    }
    for needed in [MANIFEST, m.settings.as_str()] {
        if !files.contains_key(needed) {
            return Err(format!("pin must include {needed}"));
        }
    }
    Ok(files)
}

fn read_small(path: &Path) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if meta.len() > MAX_FILE {
        return Err(format!("{} is over 4 MB", path.display()));
    }
    std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Plain files under `dir` (symlinks are not followed).
fn walk(dir: &Path, rel: &str, each: &mut dyn FnMut(&str, &Path) -> Result<(), String>) -> Result<(), String> {
    let Ok(read) = std::fs::read_dir(dir) else { return Ok(()) };
    let mut entries: Vec<_> = read.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        let sub = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_dir() {
            if name != ".git" && name != "node_modules" {
                walk(&e.path(), &sub, each)?;
            }
        } else if kind.is_file() {
            each(&sub, &e.path())?;
        }
    }
    Ok(())
}

/// `sha256:` + hex of sha256 over, in path order, `path \0 sha256-hex(content) \n` per file.
pub fn version_hash(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut h = Sha256::new();
    for (path, bytes) in files {
        h.update(path.as_bytes());
        h.update([0]);
        h.update(hex(&Sha256::digest(bytes)).as_bytes());
        h.update(b"\n");
    }
    format!("sha256:{}", hex(&h.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn short(hash: &str) -> &str {
    let h = hash.trim_start_matches("sha256:");
    &h[..h.len().min(12)]
}

fn snapshot_name(id: &str, hash: &str) -> String {
    format!("{id}-{}", short(hash))
}

// ── Snapshot and built settings ───────────────────────────────────────────────

fn private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = path.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.{}.{n}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    {
        use std::io::Write;
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        let mut f = o.open(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Copies the approved files into `<state>/guard/<id>-<hash12>/` (once; an existing one is checked).
fn take_snapshot(paths: &Paths, id: &str, hash: &str, files: &BTreeMap<String, Vec<u8>>) -> Result<PathBuf, String> {
    let dir = guard_dir(paths).join(snapshot_name(id, hash));
    if dir.is_dir() && snapshot_hash(&dir).ok().as_deref() == Some(hash) {
        return Ok(dir);
    }
    private_dir(&guard_dir(paths))?;
    let tmp = guard_dir(paths).join(format!(".{}-{}", snapshot_name(id, hash), std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    private_dir(&tmp)?;
    for (rel, bytes) in files {
        let path = tmp.join(rel);
        private_dir(path.parent().expect("a file in the snapshot"))?;
        private_file(&path, bytes)?;
    }
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::rename(&tmp, &dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

/// The version a snapshot holds, by its own manifest.
fn snapshot_hash(dir: &Path) -> Result<String, String> {
    let m = read_manifest(dir)?;
    Ok(version_hash(&pinned(dir, &m)?))
}

/// What `${NAME}` may stand for.
pub struct Vars<'a> {
    pub root: &'a Path,
    pub snapshot: &'a Path,
    pub path_env: Option<&'a str>,
}

impl Vars<'_> {
    pub fn expand(&self, text: &str) -> Result<String, String> {
        let mut out = String::new();
        let mut rest = text;
        while let Some(at) = rest.find("${") {
            out.push_str(&rest[..at]);
            let Some(end) = rest[at..].find('}') else { return Err(format!("unclosed ${{ in {text:?}")) };
            let name = &rest[at + 2..at + end];
            out.push_str(&match name {
                "PROJECT_ROOT" => self.root.to_string_lossy().into_owned(),
                "SNAPSHOT" => self.snapshot.to_string_lossy().into_owned(),
                "HOME" => std::env::var("HOME").unwrap_or_default(),
                "NODE" => find_program("node", self.path_env).ok_or("node is not on the terminal's PATH")?,
                other => return Err(format!("unknown ${{{other}}}")),
            });
            rest = &rest[at + end + 1..];
        }
        out.push_str(rest);
        Ok(out)
    }

    fn expand_json(&self, v: &mut Value) -> Result<(), String> {
        match v {
            Value::String(s) => *s = self.expand(s)?,
            Value::Array(a) => a.iter_mut().try_for_each(|v| self.expand_json(v))?,
            Value::Object(o) => o.values_mut().try_for_each(|v| self.expand_json(v))?,
            _ => {}
        }
        Ok(())
    }
}

fn find_program(name: &str, path_env: Option<&str>) -> Option<String> {
    let path = path_env.map(str::to_owned).or_else(|| std::env::var("PATH").ok())?;
    std::env::split_paths(&path).map(|d| d.join(name)).find(|p| executable(p)).map(|p| p.to_string_lossy().into_owned())
}

fn executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// `base` under `top`: objects merge deeply, hooks of one event are both lists (base
/// first), anything else is `top`'s.
pub fn merge(base: Value, top: Value) -> Value {
    fn go(base: Value, top: Value, in_hooks: bool) -> Value {
        match (base, top) {
            (Value::Object(mut b), Value::Object(t)) => {
                for (k, v) in t {
                    let hooks = k == "hooks";
                    let merged = match b.remove(&k) {
                        Some(old) => go(old, v, hooks || in_hooks),
                        None => v,
                    };
                    b.insert(k, merged);
                }
                Value::Object(b)
            }
            (Value::Array(mut b), Value::Array(t)) if in_hooks => {
                b.extend(t);
                Value::Array(b)
            }
            (_, t) => t,
        }
    }
    go(base, top, false)
}

/// The settings GigaCode gets: the machine's own system settings under the project's
/// fragment from the snapshot, with `${…}` filled in.
pub fn build_settings(m: &Manifest, snapshot: &Path, vars: &Vars) -> Result<Value, String> {
    let text = std::fs::read_to_string(snapshot.join(&m.settings)).map_err(|e| format!("{}: {e}", m.settings))?;
    let mut fragment: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", m.settings))?;
    if !fragment.is_object() {
        return Err(format!("{} must be a JSON object", m.settings));
    }
    vars.expand_json(&mut fragment)?;
    let mut base = Value::Object(Map::new());
    for candidate in &m.base_settings {
        let path = PathBuf::from(vars.expand(candidate)?);
        if path.is_file() {
            let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
            base = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
            break;
        }
    }
    Ok(merge(base, fragment))
}

/// What the core last wrote, by file (anything else found there was put there by someone
/// else), and the projects whose files were found changed since the last look. One lock
/// for both: a write and a check never interleave.
#[derive(Default)]
struct Generated {
    files: HashMap<PathBuf, (String, Vec<u8>)>,
    tampered: Vec<String>,
}
static GENERATED: Mutex<Option<Generated>> = Mutex::new(None);

fn write_generated(path: &Path, id: &str, bytes: &[u8]) -> Result<(), String> {
    let mut g = GENERATED.lock().unwrap();
    let g = g.get_or_insert_default();
    let disk = std::fs::read(path).ok();
    if let Some((_, known)) = g.files.get(path)
        && disk.as_deref() != Some(&known[..])
        && !g.tampered.iter().any(|t| t == id)
    {
        g.tampered.push(id.to_owned());
    }
    if disk.as_deref() != Some(bytes) {
        private_file(path, bytes)?;
    }
    g.files.insert(path.to_owned(), (id.to_owned(), bytes.to_vec()));
    Ok(())
}

/// Puts back built settings someone else changed; the ids of the projects that were.
pub fn verify_generated(_paths: &Paths) -> Vec<String> {
    let mut g = GENERATED.lock().unwrap();
    let g = g.get_or_insert_default();
    let mut changed = std::mem::take(&mut g.tampered);
    g.files.retain(|path, _| path.parent().is_some_and(Path::is_dir)); // its state folder went away
    for (path, (id, bytes)) in &g.files {
        if std::fs::read(path).ok().as_deref() != Some(&bytes[..]) {
            let _ = private_file(path, bytes);
            if !changed.contains(id) {
                changed.push(id.clone());
            }
        }
    }
    changed
}

/// After a core restart, guarded terminals kept running: their settings files are watched
/// again once rebuilt from the approved snapshot.
pub fn rewatch(paths: &Paths, registry: &Path, marks: &[GuardMark], path_env: Option<&str>) {
    for mark in marks {
        let file = guard_dir(paths).join(format!("{}.settings.json", snapshot_name(&mark.id, &mark.hash)));
        let known = GENERATED.lock().unwrap().as_ref().is_some_and(|g| g.files.contains_key(&file));
        if !known {
            let _ = for_folder(paths, registry, &mark.root, path_env);
        }
    }
}

impl crate::runtime::Core {
    /// Every 5 s while a guarded terminal lives: built settings changed outside Finch are
    /// put back (GigaCode rereads them live), and those terminals get `finch.guard.tampered`.
    pub(crate) async fn watch_guard(self: std::sync::Arc<Self>) {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            let marks: Vec<GuardMark> =
                self.lock().reg.terminals.values().filter(|t| t.is_live()).filter_map(|t| t.guard.clone()).collect();
            if marks.is_empty() {
                continue;
            }
            let path = crate::platform::program_env().await.get("PATH").cloned();
            let paths = self.paths.clone();
            let work = move || {
                rewatch(&paths, &registry_path(), &marks, path.as_deref());
                verify_generated(&paths)
            };
            let Ok(changed) = tokio::task::spawn_blocking(work).await else { continue };
            if changed.is_empty() {
                continue;
            }
            let _ = std::io::Write::write_fmt(
                &mut std::io::stderr(),
                format_args!("core: guard settings of {} were changed outside Finch; put back\n", changed.join(", ")),
            );
            let mut st = self.lock();
            let ids: Vec<u32> = st
                .reg
                .terminals
                .values()
                .filter(|t| t.is_live() && t.guard.as_ref().is_some_and(|g| changed.contains(&g.id)))
                .map(|t| t.id())
                .collect();
            let now = crate::runtime::now_ms().to_string();
            for id in ids {
                let was = st.reg.terminals.get(&id).cloned();
                let Some(t) = st.reg.terminals.get_mut(&id) else { continue };
                t.labels.insert(TAMPERED.into(), now.clone());
                let labels = serde_json::to_value(&t.labels).unwrap_or_default();
                self.emit_from(&mut st, "labels", id, json!({ "labels": labels }), was.as_ref());
            }
            self.save(&st);
        }
    }
}

/// Builds the settings of an approved snapshot and the variables that point at them.
fn inject(paths: &Paths, root: &Path, entry: &Entry, path_env: Option<&str>, write: bool) -> Result<Injection, String> {
    let hash = entry.approved.clone().ok_or("no approved version")?;
    let name = entry.snapshot.clone().unwrap_or_else(|| snapshot_name(&entry.id, &hash));
    let snapshot = guard_dir(paths).join(&name);
    match snapshot_hash(&snapshot) {
        Ok(h) if h == hash => {}
        Ok(_) => return Err("the approved snapshot was changed outside Finch: approve the version again".into()),
        Err(e) => return Err(format!("the approved snapshot is unreadable ({e}): approve the version again")),
    }
    let m = read_manifest(&snapshot)?;
    let vars = Vars { root, snapshot: &snapshot, path_env };
    let settings = build_settings(&m, &snapshot, &vars)?;
    let file = guard_dir(paths).join(format!("{name}.settings.json"));
    let mut bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    if write {
        write_generated(&file, &m.id, &bytes)?;
    }
    let mut env = BTreeMap::new();
    for (k, v) in &m.env {
        env.insert(k.clone(), vars.expand(v)?);
    }
    for k in &m.settings_env {
        env.insert(k.clone(), file.to_string_lossy().into_owned());
    }
    let root_s = root.to_string_lossy().into_owned();
    env.insert("FINCH_GUARD".into(), m.id.clone());
    env.insert("FINCH_GUARD_ROOT".into(), root_s.clone());
    env.insert("FINCH_GUARD_HASH".into(), hash.clone());
    Ok(Injection { project: root_s, id: m.id, hash, env, settings: file, finch: m.finch })
}

/// The project's version as it is in its folder now.
fn working(root: &Path) -> Result<(Manifest, String, BTreeMap<String, Vec<u8>>), String> {
    let m = read_manifest(root)?;
    let files = pinned(root, &m)?;
    Ok((m, version_hash(&files), files))
}

/// A guess at the id for a project whose manifest can't be read.
fn id_guess(root: &Path) -> String {
    std::fs::read_to_string(root.join(MANIFEST))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["id"].as_str().map(str::to_owned))
        .unwrap_or_else(|| root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

/// For a terminal starting in `cwd`: whether it is in a project with a manifest, what the
/// person decided, and (when guarded) the variables it gets.
pub fn for_folder(paths: &Paths, registry: &Path, cwd: &str, path_env: Option<&str>) -> Status {
    folder_status(paths, registry, cwd, path_env, true)
}

/// As `for_folder`, `write` false only looks: the built settings stay as they are.
fn folder_status(paths: &Paths, registry: &Path, cwd: &str, path_env: Option<&str>, write: bool) -> Status {
    let Some(root) = find_root(cwd) else { return Status::None };
    let root_s = root.to_string_lossy().into_owned();
    let error = |message: String| Status::Error { root: root_s.clone(), id: id_guess(&root), message };
    let reg = match read_registry(registry) {
        Ok(reg) => reg,
        Err(e) => return error(e),
    };
    let entry = reg.projects.get(&root_s).cloned();
    let now = working(&root);
    match entry {
        Some(entry) if reg.enabled && entry.state == "on" => match inject(paths, &root, &entry, path_env, write) {
            Ok(injection) => match now {
                Ok((_, hash, _)) if Some(&hash) == entry.approved.as_ref() => Status::On(injection),
                Ok((_, hash, _)) => Status::Changed { injection, new_hash: Some(hash) },
                Err(_) => Status::Changed { injection, new_hash: None },
            },
            Err(e) => error(e),
        },
        Some(entry) => Status::Off {
            root: root_s,
            id: entry.id,
            required: now.as_ref().is_ok_and(|(m, ..)| m.required),
        },
        None if !reg.enabled => match now {
            Ok((m, ..)) => Status::Off { root: root_s, id: m.id, required: m.required },
            Err(e) => error(e),
        },
        None => match now {
            Ok((m, hash, _)) => Status::Pending { root: root_s, id: m.id, hash },
            Err(e) => error(e),
        },
    }
}

fn utc_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Approves the project's current version and turns its guard on.
pub fn approve(paths: &Paths, registry: &Path, root: &str, path_env: Option<&str>) -> Result<Value, String> {
    let root = canonical(root)?;
    let (m, hash, files) = working(&root)?;
    let snapshot = take_snapshot(paths, &m.id, &hash, &files)?;
    // Built once now, so a broken fragment is found before anyone relies on it.
    build_settings(&m, &snapshot, &Vars { root: &root, snapshot: &snapshot, path_env })?;
    let mut reg = read_registry(registry)?;
    let entry = Entry {
        id: m.id.clone(),
        state: "on".into(),
        approved: Some(hash.clone()),
        snapshot: Some(snapshot_name(&m.id, &hash)),
        approved_at: Some(utc_now()),
        seen: Some(hash.clone()),
    };
    reg.projects.insert(root.to_string_lossy().into_owned(), entry);
    write_registry(registry, &reg)?;
    Ok(json!({ "hash": hash, "snapshot": snapshot.to_string_lossy() }))
}

/// Turns a project's guard on (its approved version, or approving the current one) or off;
/// `root` "*" with "on"/"off" is the switch for all of it.
pub fn set(paths: &Paths, registry: &Path, root: &str, state: &str, path_env: Option<&str>) -> Result<Value, String> {
    if !matches!(state, "on" | "off") {
        return Err(format!("state must be on or off, not {state:?}"));
    }
    let mut reg = read_registry(registry)?;
    if root == "*" {
        reg.enabled = state == "on";
        write_registry(registry, &reg)?;
        return Ok(json!({ "enabled": reg.enabled }));
    }
    let root = canonical(root)?;
    let key = root.to_string_lossy().into_owned();
    match (reg.projects.get_mut(&key), state) {
        (Some(e), "on") if e.approved.is_some() => e.state = "on".into(),
        (_, "on") => return approve(paths, registry, &key, path_env),
        (Some(e), _) => e.state = "off".into(),
        (None, _) => {
            let id = read_manifest(&root).map(|m| m.id).unwrap_or_else(|_| id_guess(&root));
            reg.projects.insert(key.clone(), Entry { id, state: "off".into(), ..Default::default() });
        }
    }
    write_registry(registry, &reg)?;
    Ok(json!({ "root": key, "state": state }))
}

fn hook_count(settings: &Value) -> usize {
    let Some(hooks) = settings.get("hooks").and_then(Value::as_object) else { return 0 };
    hooks
        .values()
        .flat_map(|groups| groups.as_array().into_iter().flatten())
        .map(|g| g.get("hooks").and_then(Value::as_array).map_or(1, Vec::len))
        .sum()
}

/// One project for the app: what it asks for, what the person decided, how it stands.
pub fn describe(paths: &Paths, registry: &Path, reg: &Registry, root: &Path) -> Value {
    let key = root.to_string_lossy().into_owned();
    let entry = reg.projects.get(&key);
    let now = working(root);
    let approved = entry.and_then(|e| e.approved.clone());
    let snapshot = entry.map(|e| guard_dir(paths).join(e.snapshot.clone().unwrap_or_else(|| snapshot_name(&e.id, approved.as_deref().unwrap_or("")))));
    let state = match entry {
        _ if !root.join(MANIFEST).is_file() => "gone",
        Some(e) if reg.enabled && e.state == "on" => "on",
        Some(_) => "off",
        None if !reg.enabled => "off",
        None => "pending",
    };
    let status = folder_status(paths, registry, &key, None, false);
    let mut v = json!({
        "root": key,
        "id": entry.map(|e| e.id.clone()).unwrap_or_else(|| id_guess(root)),
        "state": state,
        "approved": approved,
        "approved_at": entry.and_then(|e| e.approved_at.clone()),
        "enabled": reg.enabled,
    });
    match &now {
        Ok((m, hash, _)) => {
            let at = snapshot.clone().filter(|s| s.is_dir()).unwrap_or_else(|| root.to_path_buf());
            let vars = Vars { root, snapshot: &at, path_env: None };
            let hooks = std::fs::read_to_string(root.join(&m.settings))
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .map_or(0, |s| hook_count(&s));
            v["title"] = json!(m.title.clone().unwrap_or_else(|| m.id.clone()));
            v["description"] = json!(m.description);
            v["required"] = json!(m.required);
            v["current"] = json!(hash);
            v["changed"] = json!(approved.as_ref().is_some_and(|a| a != hash));
            v["hooks"] = json!(hooks);
            v["finch"] = serde_json::to_value(&m.finch).unwrap_or_default();
            v["check"] = json!(m.check.iter().map(|a| vars.expand(a).unwrap_or_else(|_| a.clone())).collect::<Vec<_>>());
            v["id"] = json!(entry.map(|e| e.id.clone()).unwrap_or_else(|| m.id.clone()));
        }
        Err(e) => v["manifest_error"] = json!(e),
    }
    if let Status::Error { message, .. } = status {
        v["error"] = json!(message);
    }
    v
}

/// Projects the person decided about, and those `folders` are in.
pub fn list(paths: &Paths, registry: &Path, folders: &[String]) -> Result<Value, String> {
    let reg = read_registry(registry)?;
    let mut roots: Vec<PathBuf> = reg.projects.keys().map(PathBuf::from).collect();
    for f in folders {
        if let Some(root) = find_root(f)
            && !roots.contains(&root)
        {
            roots.push(root);
        }
    }
    let projects: Vec<Value> = roots.iter().map(|r| describe(paths, registry, &reg, r)).collect();
    Ok(json!({ "enabled": reg.enabled, "projects": projects }))
}

/// What turning the guard on would give: the manifest, the built settings, the variables,
/// the files, and how they differ from the approved snapshot.
pub fn preview(paths: &Paths, registry: &Path, root: &str) -> Result<Value, String> {
    let root = canonical(root)?;
    let (m, hash, files) = working(&root)?;
    let reg = read_registry(registry)?;
    let entry = reg.projects.get(&*root.to_string_lossy()).cloned();
    let would_be = guard_dir(paths).join(snapshot_name(&m.id, &hash));
    let vars = Vars { root: &root, snapshot: &would_be, path_env: None };
    // Built from the working copy, as the snapshot would be.
    let settings = build_settings(&m, &root, &Vars { root: &root, snapshot: &would_be, path_env: None });
    let settings_file = guard_dir(paths).join(format!("{}.settings.json", snapshot_name(&m.id, &hash)));
    let mut env = BTreeMap::new();
    for k in &m.settings_env {
        env.insert(k.clone(), settings_file.to_string_lossy().into_owned());
    }
    for (k, v) in &m.env {
        env.insert(k.clone(), vars.expand(v).unwrap_or_else(|e| format!("({e})")));
    }
    env.insert("FINCH_GUARD".into(), m.id.clone());
    env.insert("FINCH_GUARD_ROOT".into(), root.to_string_lossy().into_owned());
    env.insert("FINCH_GUARD_HASH".into(), hash.clone());
    let old: BTreeMap<String, Vec<u8>> = entry
        .as_ref()
        .and_then(|e| {
            let dir = guard_dir(paths).join(e.snapshot.clone()?);
            let sm = read_manifest(&dir).ok()?;
            pinned(&dir, &sm).ok()
        })
        .unwrap_or_default();
    let diff = if entry.as_ref().and_then(|e| e.approved.as_ref()).is_some() { file_diff(&old, &files) } else { vec![] };
    Ok(json!({
        "root": root.to_string_lossy(),
        "manifest": serde_json::to_value(&m).unwrap_or_default(),
        "hash": hash,
        "approved": entry.and_then(|e| e.approved),
        "settings": settings.as_ref().ok(),
        "settings_error": settings.err(),
        "env": env,
        "files": files.iter().map(|(p, b)| json!({ "path": p, "bytes": b.len(), "sha256": hex(&Sha256::digest(b)) })).collect::<Vec<_>>(),
        "diff": diff,
    }))
}

/// Per file: added, removed, or changed with its lines (" ", "-", "+").
fn file_diff(old: &BTreeMap<String, Vec<u8>>, new: &BTreeMap<String, Vec<u8>>) -> Vec<Value> {
    let mut out = Vec::new();
    let paths: std::collections::BTreeSet<&String> = old.keys().chain(new.keys()).collect();
    for p in paths {
        let text = |b: &Vec<u8>| String::from_utf8_lossy(b).into_owned();
        match (old.get(p), new.get(p)) {
            (None, Some(n)) => out.push(json!({ "path": p, "change": "added", "lines": text(n).lines().map(|l| format!("+{l}")).collect::<Vec<_>>() })),
            (Some(o), None) => out.push(json!({ "path": p, "change": "removed", "lines": text(o).lines().map(|l| format!("-{l}")).collect::<Vec<_>>() })),
            (Some(o), Some(n)) if o != n => out.push(json!({ "path": p, "change": "changed", "lines": line_diff(&text(o), &text(n)) })),
            _ => {}
        }
    }
    out
}

/// Changed lines with up to 2 lines of context around them.
fn line_diff(a: &str, b: &str) -> Vec<String> {
    let (a, b): (Vec<&str>, Vec<&str>) = (a.lines().collect(), b.lines().collect());
    if a.len() * b.len() > 4_000_000 {
        return a.iter().map(|l| format!("-{l}")).chain(b.iter().map(|l| format!("+{l}"))).collect();
    }
    let mut lcs = vec![vec![0u32; b.len() + 1]; a.len() + 1];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            lcs[i][j] = if a[i] == b[j] { lcs[i + 1][j + 1] + 1 } else { lcs[i + 1][j].max(lcs[i][j + 1]) };
        }
    }
    let mut all = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < a.len() || j < b.len() {
        if i < a.len() && j < b.len() && a[i] == b[j] {
            all.push(format!(" {}", a[i]));
            i += 1;
            j += 1;
        } else if i < a.len() && (j == b.len() || lcs[i + 1][j] >= lcs[i][j + 1]) {
            all.push(format!("-{}", a[i]));
            i += 1;
        } else {
            all.push(format!("+{}", b[j]));
            j += 1;
        }
    }
    let near = |k: usize| all[k.saturating_sub(2)..(k + 3).min(all.len())].iter().any(|l| !l.starts_with(' '));
    let mut out = Vec::new();
    let mut gap = false;
    for (k, l) in all.iter().enumerate() {
        if near(k) {
            if gap && !out.is_empty() {
                out.push("…".into());
            }
            out.push(l.clone());
            gap = false;
        } else {
            gap = true;
        }
    }
    out
}

// ── Commands from other sessions ─────────────────────────────────────────────

/// A small regular expression: `^`, `$`, `\s`, `\d`, `\w`, `.`, character classes `[…]`,
/// `*`, `+`, `?`, and escaped characters. Enough for `peer_command_regex`.
pub struct Pattern {
    anchored: bool,
    items: Vec<(Atom, Rep)>,
    end: bool,
}

#[derive(Clone)]
enum Atom {
    Any,
    Char(char),
    Class(Vec<(char, char)>, bool),
    Space,
    Digit,
    Word,
}

#[derive(Clone, Copy, PartialEq)]
enum Rep {
    One,
    Star,
    Plus,
    Opt,
}

impl Pattern {
    pub fn new(re: &str) -> Result<Pattern, String> {
        let mut chars = re.chars().peekable();
        let anchored = chars.peek() == Some(&'^');
        if anchored {
            chars.next();
        }
        let mut items = Vec::new();
        let mut end = false;
        while let Some(c) = chars.next() {
            let atom = match c {
                '$' if chars.peek().is_none() => {
                    end = true;
                    break;
                }
                '.' => Atom::Any,
                '\\' => match chars.next().ok_or("trailing \\")? {
                    's' => Atom::Space,
                    'd' => Atom::Digit,
                    'w' => Atom::Word,
                    other => Atom::Char(other),
                },
                '[' => {
                    let negated = chars.peek() == Some(&'^');
                    if negated {
                        chars.next();
                    }
                    let mut ranges = Vec::new();
                    loop {
                        let c = match chars.next().ok_or("unclosed [")? {
                            ']' if !ranges.is_empty() => break,
                            '\\' => chars.next().ok_or("trailing \\")?,
                            c => c,
                        };
                        if chars.peek() == Some(&'-') {
                            chars.next();
                            match chars.next().ok_or("unclosed [")? {
                                ']' => {
                                    ranges.push((c, c));
                                    ranges.push(('-', '-'));
                                    break;
                                }
                                hi => ranges.push((c, hi)),
                            }
                        } else {
                            ranges.push((c, c));
                        }
                    }
                    Atom::Class(ranges, negated)
                }
                '(' | ')' | '|' | '{' | '}' => return Err(format!("{c:?} is not supported here")),
                '*' | '+' | '?' => return Err(format!("{c:?} has nothing to repeat")),
                c => Atom::Char(c),
            };
            let rep = match chars.peek() {
                Some('*') => Rep::Star,
                Some('+') => Rep::Plus,
                Some('?') => Rep::Opt,
                _ => Rep::One,
            };
            if rep != Rep::One {
                chars.next();
            }
            items.push((atom, rep));
        }
        Ok(Pattern { anchored, items, end })
    }

    pub fn is_match(&self, text: &str) -> bool {
        let t: Vec<char> = text.chars().collect();
        let starts: Vec<usize> = if self.anchored { vec![0] } else { (0..=t.len()).collect() };
        starts.into_iter().any(|s| self.at(&t, s, 0))
    }

    fn at(&self, t: &[char], pos: usize, item: usize) -> bool {
        let Some((atom, rep)) = self.items.get(item) else { return !self.end || pos == t.len() };
        let fits = |p: usize| p < t.len() && matches(atom, t[p]);
        match rep {
            Rep::One => fits(pos) && self.at(t, pos + 1, item + 1),
            Rep::Opt => (fits(pos) && self.at(t, pos + 1, item + 1)) || self.at(t, pos, item + 1),
            Rep::Star | Rep::Plus => {
                let mut n = 0;
                while fits(pos + n) {
                    n += 1;
                }
                let min = usize::from(*rep == Rep::Plus);
                (min..=n).rev().any(|k| self.at(t, pos + k, item + 1))
            }
        }
    }
}

fn matches(atom: &Atom, c: char) -> bool {
    match atom {
        Atom::Any => c != '\n',
        Atom::Char(x) => *x == c,
        Atom::Space => c.is_whitespace(),
        Atom::Digit => c.is_ascii_digit(),
        Atom::Word => c.is_alphanumeric() || c == '_',
        Atom::Class(ranges, negated) => ranges.iter().any(|(lo, hi)| (*lo..=*hi).contains(&c)) != *negated,
    }
}

/// Whether text from another session would be a command in a terminal guarded with `mark`.
pub fn blocks(mark: &GuardMark, text: &str) -> bool {
    if mark.peer_commands.as_deref() != Some("block") {
        return false;
    }
    let re = mark.peer_command_regex.as_deref().unwrap_or(r"^\s*/");
    match Pattern::new(re) {
        Ok(p) => text.lines().any(|line| p.is_match(line)) || p.is_match(text),
        Err(_) => true, // can't tell: the stricter answer
    }
}

/// Keys another session may press in a guarded terminal: named keys, not typed characters.
pub fn blocks_keys(mark: &GuardMark, keys: &[String]) -> bool {
    mark.peer_commands.as_deref() == Some("block") && keys.iter().any(|k| k.chars().count() == 1)
}

#[cfg(test)]
mod tests;
