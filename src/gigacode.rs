//! Finch: GigaCode CLI's own session logs, read for three things mods show:
//! the sessions a folder has (to continue one when a project, a session or a
//! worktree opens), the key messages of a session (the feed: what the person
//! asked and what the AI answered, without the work in between), and its usage
//! (tokens by model, duration).
//!
//! GigaCode (a Qwen Code fork) writes `<base>/projects/<folder>/chats/<id>.jsonl`,
//! one JSON record a line: `user` / `assistant` records with `message.parts`
//! (`text`, `thought`, `functionCall`, `functionResponse`), assistant ones with
//! `model` and `usageMetadata`; and `<base>/sessions/<pid>.json` naming the
//! session a running process writes. `<base>` is `~/.gigacode` (or another
//! `~/.giga*` folder of a GigaCode build; `~/.qwen` when a build kept Qwen's).
//!
//! Logs of 20-hour sessions run to tens of megabytes: each file is read once
//! and then only from where the last read stopped (`CACHE`), off the UI thread.

pub mod search;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Messages of the person this short, or only one of these words, are steering,
/// not a task: the feed keeps them out unless asked ("да", "продолжай", "ok").
const SHORT: usize = 15;
const STEER: &[&str] = &[
    "да", "нет", "ок", "окей", "ага", "угу", "продолжай", "продолжи", "продолжить", "давай", "далее", "дальше",
    "го", "поехали", "верно", "хорошо", "отлично", "спасибо", "поправь", "исправь", "сделай", "делай", "стоп",
    "yes", "no", "ok", "okay", "continue", "go", "go on", "next", "proceed", "fix it", "do it", "thanks", "stop",
];

fn home() -> PathBuf {
    crate::mods::home()
}

/// The folders GigaCode keeps its files in: `~/.gigacode` first, then other
/// GigaCode builds' (`~/.gigacode-qa`, `~/.gc…`), and `~/.qwen` only when none
/// of them has any projects (a build that kept Qwen's folder).
pub fn bases() -> Vec<PathBuf> {
    let home = home();
    let mut out = vec![home.join(".gigacode")];
    if let Ok(dir) = std::fs::read_dir(&home) {
        let mut more: Vec<PathBuf> = dir
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                let n = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
                (n.starts_with(".giga") || n.starts_with(".gc")) && n != ".gigacode" && p.join("projects").is_dir()
            })
            .collect();
        more.sort();
        out.extend(more);
    }
    if !out.iter().any(|b| b.join("projects").is_dir()) {
        out.push(home.join(".qwen"));
    }
    out
}

/// GigaCode's name for a folder: every character but letters and digits is "-".
pub fn folder_key(folder: &str) -> String {
    folder.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// A session log, not a side file (`<id>.runtime.json`, `<id>.title.json`).
fn is_log(p: &Path) -> bool {
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    name.ends_with(".jsonl") && name.matches('.').count() == 1
}

fn modified_ms(p: &Path) -> u64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn id_of(p: &Path) -> String {
    p.file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_owned()
}

/// The text a record's parts say, without thoughts; and whether it is a tool's result.
fn text_of(message: &Value) -> (String, bool) {
    let mut text = String::new();
    let mut tool = false;
    for part in message.get("parts").and_then(Value::as_array).into_iter().flatten() {
        if part.get("functionResponse").is_some() || part.get("functionCall").is_some() {
            tool = true;
            continue;
        }
        if part.get("thought").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(t);
        }
    }
    (text.trim().to_owned(), tool)
}

/// Steering, not a task: short, or one of `STEER`, or a number picked in a dialog.
pub fn is_steer(text: &str) -> bool {
    let t = text.trim().trim_end_matches(['.', '!', ',', ')']).to_lowercase();
    t.chars().count() < SHORT || STEER.contains(&t.as_str()) || t.chars().all(|c| c.is_ascii_digit())
}

/// A message another session sent (`<hc from="t3 autotests" reach="…">text</hc>`):
/// who it is from and what it says.
fn from_peer(text: &str) -> Option<(String, String)> {
    let rest = text.trim().strip_prefix("<hc from=\"")?;
    let (from, rest) = rest.split_once('"')?;
    let body = rest.split_once('>')?.1;
    let body = body.trim_end().strip_suffix("</hc>").unwrap_or(body);
    Some((from.to_owned(), body.trim().to_owned()))
}

/// `hc send [flags] <to> "<text>"` in a shell command: the address and the text.
fn sent_to(command: &str) -> Option<(String, String)> {
    let rest = command.trim().strip_prefix("hc send ")?;
    let mut words = rest.trim_start();
    // Flags before the address (--wait, --if idle, --timeout 60, --force).
    loop {
        let Some(flag) = words.strip_prefix("--") else { break };
        let (name, after) = flag.split_once(' ').unwrap_or((flag, ""));
        words = after.trim_start();
        if matches!(name, "if" | "timeout") {
            words = words.split_once(' ').map(|(_, a)| a.trim_start()).unwrap_or("");
        }
    }
    let (to, text) = words.split_once(' ')?;
    let text = text.trim();
    let text = text.strip_prefix('"').and_then(|t| t.strip_suffix('"')).or_else(|| text.strip_prefix('\'').and_then(|t| t.strip_suffix('\''))).unwrap_or(text);
    Some((to.to_owned(), text.replace("\\\"", "\"")))
}

/// A folder's sessions, newest first: id, log, when last written, size, the
/// first thing the person asked and the branch it started on. `limit` at most.
pub fn sessions(folder: &str, limit: usize) -> Vec<Value> {
    let key = folder_key(folder.trim_end_matches('/'));
    let mut logs: Vec<PathBuf> = bases()
        .iter()
        .filter_map(|b| std::fs::read_dir(b.join("projects").join(&key).join("chats")).ok())
        .flat_map(|d| d.flatten().map(|e| e.path()))
        .filter(|p| is_log(p))
        .collect();
    logs.sort_by_key(|p| std::cmp::Reverse(modified_ms(p)));
    logs.truncate(limit);
    logs.iter()
        .map(|p| {
            let (first, branch) = opening(p);
            json!({
                "id": id_of(p), "path": p.to_string_lossy(), "modified": modified_ms(p),
                "size": std::fs::metadata(p).map(|m| m.len()).unwrap_or(0), "first": first, "branch": branch,
            })
        })
        .filter(|s| !s["first"].as_str().unwrap_or_default().is_empty())
        .collect()
}

/// The first real request in a log (from its first 256 KiB) and its branch.
fn opening(p: &Path) -> (String, Option<String>) {
    let mut head = Vec::new();
    if let Ok(f) = std::fs::File::open(p) {
        let _ = f.take(256 * 1024).read_to_end(&mut head);
    }
    let head = String::from_utf8_lossy(&head);
    let mut branch = None;
    for line in head.lines() {
        let Ok(r) = serde_json::from_str::<Value>(line) else { continue };
        if branch.is_none() {
            branch = r.get("gitBranch").and_then(Value::as_str).filter(|b| !b.is_empty()).map(str::to_owned);
        }
        if r.get("type").and_then(Value::as_str) == Some("user") {
            let (text, tool) = text_of(r.get("message").unwrap_or(&Value::Null));
            if !tool && !text.is_empty() && !text.starts_with('/') {
                return (text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(160).collect(), branch);
            }
        }
    }
    (String::new(), branch)
}

/// The log of the session a process writes (`<base>/sessions/<pid>.json`), for
/// the terminal's foreground program `pid` or a program it started.
pub fn log_of_process(pid: u32) -> Option<PathBuf> {
    for base in bases() {
        let Ok(dir) = std::fs::read_dir(base.join("sessions")) else { continue };
        for f in dir.flatten() {
            let Ok(text) = std::fs::read_to_string(f.path()) else { continue };
            let Ok(d) = serde_json::from_str::<Value>(&text) else { continue };
            let (Some(owner), Some(id)) = (d.get("pid").and_then(Value::as_u64), d.get("sessionId").and_then(Value::as_str)) else { continue };
            if owner as u32 == pid || parent_of(owner as u32) == Some(pid) {
                return log_by_id(id);
            }
        }
    }
    None
}

fn parent_of(pid: u32) -> Option<u32> {
    let out = std::process::Command::new("ps").args(["-o", "ppid=", "-p", &pid.to_string()]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

/// A session's log by its id, in any project of any GigaCode folder.
pub fn log_by_id(id: &str) -> Option<PathBuf> {
    if id.is_empty() || id.contains(['/', '\\']) {
        return None;
    }
    let name = format!("{id}.jsonl");
    bases().iter().filter_map(|b| std::fs::read_dir(b.join("projects")).ok()).flat_map(|d| d.flatten()).map(|e| e.path().join("chats").join(&name)).find(|p| p.is_file())
}

/// Makes session `id` continuable from `folder` (a new worktree): GigaCode
/// finds a session only among its folder's own, by the `cwd` its records name.
/// The log is copied there with `cwd` set to `folder`; the original stays as it
/// was, so the two go on separately from here. Returns the copy.
pub fn carry(id: &str, folder: &str) -> Result<PathBuf, String> {
    let from = log_by_id(id).ok_or_else(|| format!("no GigaCode session {id}"))?;
    let base = from.parent().and_then(Path::parent).and_then(Path::parent).and_then(Path::parent).ok_or("unexpected log place")?;
    let folder = folder.trim_end_matches('/');
    let dir = base.join("projects").join(folder_key(folder)).join("chats");
    let to = dir.join(format!("{id}.jsonl"));
    if to == from {
        return Ok(to);
    }
    let text = std::fs::read_to_string(&from).map_err(|e| format!("{}: {e}", from.display()))?;
    let mut out = String::with_capacity(text.len());
    for line in text.lines() {
        match serde_json::from_str::<Value>(line) {
            Ok(mut r) => {
                if r.get("cwd").is_some() {
                    r["cwd"] = json!(folder);
                }
                out.push_str(&r.to_string());
            }
            Err(_) => out.push_str(line),
        }
        out.push('\n');
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    crate::persist::write_atomic(&to, out).map_err(|e| format!("{}: {e}", to.display()))?;
    Ok(to)
}

/// One line of the feed.
#[derive(Clone, serde::Serialize)]
struct Entry {
    /// "user", "ai" or "mark" (a session started, the context was compressed).
    who: &'static str,
    at: String,
    text: String,
    /// The person's steering ("да", "продолжай"): hidden unless asked for.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    short: bool,
    /// Finch: the other session a message came from ("peer") or went to ("sent").
    #[serde(skip_serializing_if = "Option::is_none")]
    peer: Option<String>,
}

#[derive(Clone, Default, serde::Serialize)]
struct Model {
    requests: u64,
    input: u64,
    output: u64,
    thoughts: u64,
    cached: u64,
}

/// What has been read of one log so far.
#[derive(Default)]
struct LogRead {
    offset: u64,
    entries: Vec<Entry>,
    /// The AI's last words in the turn not yet ended by the person's next message.
    pending: Option<Entry>,
    models: HashMap<String, Model>,
    started: Option<String>,
    last: Option<String>,
    /// The size of the context the model was last sent (its last prompt).
    context: u64,
}

static CACHE: Mutex<Option<HashMap<PathBuf, LogRead>>> = Mutex::new(None);

impl LogRead {
    fn record(&mut self, r: &Value) {
        let at = r.get("timestamp").and_then(Value::as_str).unwrap_or_default().to_owned();
        if !at.is_empty() {
            self.started.get_or_insert_with(|| at.clone());
            self.last = Some(at.clone());
        }
        match r.get("type").and_then(Value::as_str) {
            Some("user") => {
                let (text, tool) = text_of(r.get("message").unwrap_or(&Value::Null));
                if tool || text.is_empty() {
                    return;
                }
                // The person spoke: the AI's last words before it were that turn's answer.
                self.entries.extend(self.pending.take());
                // Another session wrote (hc send): `<hc from="t3 project" …>text</hc>`.
                if let Some((from, body)) = from_peer(&text) {
                    self.entries.push(Entry { who: "peer", at, text: body, short: false, peer: Some(from) });
                    return;
                }
                let short = is_steer(&text) || text.starts_with('/');
                self.entries.push(Entry { who: "user", at, text, short, peer: None });
            }
            Some("assistant") => {
                if let Some(u) = r.get("usageMetadata") {
                    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
                    let model = r.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or("?").to_owned();
                    let m = self.models.entry(model).or_default();
                    m.requests += 1;
                    m.input += n("promptTokenCount");
                    m.output += n("candidatesTokenCount");
                    m.thoughts += n("thoughtsTokenCount");
                    m.cached += n("cachedContentTokenCount");
                    if n("promptTokenCount") > 0 {
                        self.context = n("promptTokenCount");
                    }
                }
                // This agent wrote to another session (a shell call of `hc send <to> …`).
                for part in r.pointer("/message/parts").and_then(Value::as_array).into_iter().flatten() {
                    let command = part.pointer("/functionCall/args/command").and_then(Value::as_str).unwrap_or_default();
                    if let Some((to, body)) = sent_to(command) {
                        self.entries.extend(self.pending.take());
                        self.entries.push(Entry { who: "sent", at: at.clone(), text: body, short: false, peer: Some(to) });
                    }
                }
                let (text, _) = text_of(r.get("message").unwrap_or(&Value::Null));
                if !text.is_empty() {
                    self.pending = Some(Entry { who: "ai", at, text, short: false, peer: None });
                }
            }
            Some("system") => {
                let sub = r.get("subtype").and_then(Value::as_str).unwrap_or_default();
                if sub.contains("compress") {
                    self.entries.extend(self.pending.take());
                    self.entries.push(Entry { who: "mark", at, text: "context compressed".into(), short: false, peer: None });
                }
            }
            _ => {}
        }
    }

    /// Reads the lines written since the last call (whole lines only).
    fn catch_up(&mut self, path: &Path) -> std::io::Result<()> {
        let mut f = std::fs::File::open(path)?;
        let size = f.metadata()?.len();
        if size < self.offset {
            *self = LogRead::default(); // rewritten: start over
        }
        f.seek(SeekFrom::Start(self.offset))?;
        let mut buf = Vec::new();
        f.take(size - self.offset).read_to_end(&mut buf)?;
        let Some(end) = buf.iter().rposition(|b| *b == b'\n') else { return Ok(()) };
        for line in buf[..end].split(|b| *b == b'\n') {
            if let Ok(r) = serde_json::from_slice::<Value>(line) {
                self.record(&r);
            }
        }
        self.offset += end as u64 + 1;
        Ok(())
    }

    fn report(&self, path: &Path) -> Value {
        let mut feed = self.entries.clone();
        feed.extend(self.pending.clone());
        let total = |f: fn(&Model) -> u64| self.models.values().map(f).sum::<u64>();
        json!({
            "id": id_of(path), "path": path.to_string_lossy(), "size": self.offset,
            "feed": feed,
            "usage": {
                "started": self.started, "last": self.last, "context": self.context,
                "requests": total(|m| m.requests), "input": total(|m| m.input), "output": total(|m| m.output),
                "thoughts": total(|m| m.thoughts), "cached": total(|m| m.cached),
                "models": self.models,
            },
        })
    }
}

/// A session's feed and usage, reading only what was written since the last call.
pub fn session(path: &str) -> Result<Value, String> {
    let path = crate::tail::expand(path);
    let mut cache = CACHE.lock().unwrap();
    let cache = cache.get_or_insert_with(HashMap::new);
    let state = cache.entry(path.clone()).or_default();
    state.catch_up(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(state.report(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(kind: &str, at: &str, parts: Value) -> Value {
        json!({"type": kind, "timestamp": at, "message": {"role": if kind == "user" { "user" } else { "model" }, "parts": parts}})
    }

    #[test]
    fn the_feed_keeps_requests_and_each_turns_last_answer() {
        let mut r = LogRead::default();
        r.record(&rec("user", "t1", json!([{"text": "Сделай рефакторинг по списку из 20 пунктов: 1) … 2) …"}])));
        r.record(&rec("assistant", "t2", json!([{"text": "думаю", "thought": true}, {"text": "Читаю файлы"}])));
        r.record(&rec("assistant", "t3", json!([{"functionCall": {"name": "read_file"}}])));
        r.record(&rec("user", "t4", json!([{"functionResponse": {"name": "read_file"}}])));
        r.record(&rec("assistant", "t5", json!([{"text": "Пункты 1–4 готовы. Вопрос по пункту 5?"}])));
        r.record(&rec("user", "t6", json!([{"text": "да"}])));
        r.record(&rec("assistant", "t7", json!([{"text": "Готово."}])));
        let feed = serde_json::to_value(r.report(Path::new("/x/abc.jsonl"))["feed"].clone()).unwrap();
        let who: Vec<(&str, &str, bool)> = feed.as_array().unwrap().iter()
            .map(|e| (e["who"].as_str().unwrap(), e["text"].as_str().unwrap(), e["short"].as_bool().unwrap_or(false))).collect();
        assert_eq!(who, vec![
            ("user", "Сделай рефакторинг по списку из 20 пунктов: 1) … 2) …", false),
            ("ai", "Пункты 1–4 готовы. Вопрос по пункту 5?", false),
            ("user", "да", true),
            ("ai", "Готово.", false),
        ]);
    }

    #[test]
    fn messages_between_sessions_show_with_who_wrote() {
        let mut r = LogRead::default();
        r.record(&rec("user", "t1", json!([{"text": "<hc from=\"t3 autotests\" reach=\"hc send t3 when done or stuck\">Падает экспорт в reporter.py:40</hc>"}])));
        r.record(&json!({"type": "assistant", "timestamp": "t2", "message": {"parts": [{"functionCall": {"name": "run_shell_command",
            "args": {"command": "hc send --wait t3 \"Исправил, проверь\""}}}]}}));
        let feed = r.report(Path::new("/x/a.jsonl"))["feed"].clone();
        assert_eq!((feed[0]["who"].as_str(), feed[0]["peer"].as_str(), feed[0]["text"].as_str()), (Some("peer"), Some("t3 autotests"), Some("Падает экспорт в reporter.py:40")));
        assert_eq!((feed[1]["who"].as_str(), feed[1]["peer"].as_str(), feed[1]["text"].as_str()), (Some("sent"), Some("t3"), Some("Исправил, проверь")));
    }

    #[test]
    fn usage_adds_up_by_model() {
        let mut r = LogRead::default();
        let a = |model: &str, p: u64, c: u64| json!({"type": "assistant", "timestamp": "t", "model": model, "message": {"parts": []},
            "usageMetadata": {"promptTokenCount": p, "candidatesTokenCount": c, "cachedContentTokenCount": p / 2}});
        r.record(&a("GigaCode-Max", 1000, 100));
        r.record(&a("GigaCode-Max", 3000, 50));
        r.record(&a("GigaCode-Pro", 500, 20));
        let u = &r.report(Path::new("/x/a.jsonl"))["usage"];
        assert_eq!((u["requests"].as_u64(), u["input"].as_u64(), u["output"].as_u64(), u["cached"].as_u64()), (Some(3), Some(4500), Some(170), Some(2250)));
        assert_eq!(u["models"]["GigaCode-Max"]["requests"], 2);
        assert_eq!(u["context"], 500);
    }

    #[test]
    fn steering_is_short() {
        for s in ["да", "Продолжай.", "ok", "2", "go on", "поправь"] {
            assert!(is_steer(s), "{s}");
        }
        assert!(!is_steer("Удали старые хелперы, но в 7 и 12 добавь проверку"));
        assert_eq!(folder_key("/Users/me/my repo"), "-Users-me-my-repo");
    }

    #[test]
    fn a_log_is_read_on_from_where_it_stopped() {
        let dir = std::env::temp_dir().join(format!("finch-gigacode-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s1.jsonl");
        let line = |v: Value| format!("{v}\n");
        std::fs::write(&path, line(rec("user", "t1", json!([{"text": "Первая большая задача для агента"}])))).unwrap();
        let first = session(path.to_str().unwrap()).unwrap();
        assert_eq!(first["feed"].as_array().unwrap().len(), 1);
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::io::Write::write_all(&mut f, line(rec("assistant", "t2", json!([{"text": "Сделано"}]))).as_bytes()).unwrap();
        // A line still being written waits for its newline.
        std::io::Write::write_all(&mut f, b"{\"type\":\"user\"").unwrap();
        let next = session(path.to_str().unwrap()).unwrap();
        assert_eq!(next["feed"].as_array().unwrap().len(), 2);
        assert!(next["size"].as_u64().unwrap() < std::fs::metadata(&path).unwrap().len());
        let _ = std::fs::remove_dir_all(dir);
    }
}
