//! Local, bounded, in-memory search. Only visible text is retained. Search is
//! explicitly submitted and runs off the UI thread, independently of the feed.
use super::*;
use std::io::{BufRead, BufReader};

#[derive(Default)]
struct Log {
    offset: u64,
    size: u64,
    modified: Option<std::time::SystemTime>,
    file: u64,
    folder: String,
    branch: String,
    messages: Vec<(bool, String)>,
    bytes: usize,
}

impl Log {
    fn update(&mut self, path: &Path) -> std::io::Result<()> {
        let file = std::fs::File::open(path)?;
        let meta = file.metadata()?;
        #[cfg(unix)]
        let ino = std::os::unix::fs::MetadataExt::ino(&meta);
        #[cfg(not(unix))]
        let ino = 0;
        let mtime = meta.modified().ok();
        if self.file != ino
            || meta.len() < self.size
            || (meta.len() == self.size && self.modified != mtime)
        {
            *self = Self::default();
        }
        if self.offset == meta.len() {
            return Ok(());
        }
        self.file = ino;
        self.size = meta.len();
        self.modified = mtime;
        let mut reader = BufReader::new(file);
        reader.seek(SeekFrom::Start(self.offset))?;
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf)?;
            if n == 0 {
                break;
            }
            let record = serde_json::from_slice::<Value>(&buf);
            if record.is_err() && !buf.ends_with(b"\n") {
                break;
            }
            self.offset += n as u64;
            let Ok(r) = record else { continue };
            if self.folder.is_empty() {
                self.folder = r["cwd"].as_str().unwrap_or_default().to_owned();
            }
            if self.branch.is_empty() {
                self.branch = r["gitBranch"].as_str().unwrap_or_default().to_owned();
            }
            let user = match r["type"].as_str() {
                Some("user") => true,
                Some("assistant") => false,
                _ => continue,
            };
            let (text, _) = text_of(&r["message"]);
            if text.is_empty() {
                continue;
            }
            self.bytes += text.len() + std::mem::size_of::<(bool, String)>();
            self.messages.push((user, text));
        }
        Ok(())
    }

    fn hit(&self, needle: &str) -> Option<(bool, String, usize)> {
        let mut hits = 0;
        let mut first = None;
        for (user, text) in &self.messages {
            let lower = text.to_lowercase();
            if let Some(at) = lower.find(needle) {
                hits += 1;
                first.get_or_insert_with(|| {
                    let pos = lower[..at].chars().count();
                    let start = pos.saturating_sub(65);
                    let mut snippet = text.chars().skip(start).take(850).collect::<String>();
                    if start > 0 {
                        snippet.insert(0, '…');
                    }
                    (*user, snippet)
                });
                if needle.is_empty() {
                    break;
                }
            }
        }
        first.map(|(user, snippet)| (user, snippet, hits))
    }
}

pub fn find(folder: &str, query: &str) -> Value {
    static INDEX: Mutex<Option<HashMap<PathBuf, Log>>> = Mutex::new(None);
    let mut guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    let needle = query.trim().to_lowercase();
    let folder = folder.trim_end_matches('/');
    let mut paths = vec![];
    let mut roots = bases();
    if !crate::edition::CLOSED && !roots.contains(&home().join(".qwen")) {
        roots.push(home().join(".qwen"));
    }
    for root in roots {
        let agent = match root.file_name().and_then(|s| s.to_str()) {
            Some(".gigacode-qa") => "gigacode-qa",
            Some(".qwen") if !crate::edition::CLOSED => "qwen",
            _ => "gigacode",
        };
        let projects = root.join("projects");
        let dirs = if folder.is_empty() {
            std::fs::read_dir(projects)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .collect::<Vec<_>>()
        } else {
            vec![projects.join(folder_key(folder))]
        };
        for dir in dirs {
            for file in std::fs::read_dir(dir.join("chats"))
                .into_iter()
                .flatten()
                .flatten()
            {
                let path = file.path();
                if is_log(&path) && file.file_type().is_ok_and(|t| t.is_file()) {
                    paths.push((modified_ms(&path), path, agent));
                }
            }
        }
    }
    paths.sort_by_key(|(mtime, _, _)| std::cmp::Reverse(*mtime));
    let mut out = vec![];
    let mut skipped = 0;
    let mut total = cache.values().map(|l| l.bytes).sum::<usize>();
    for (modified, path, agent) in paths {
        let log = cache.entry(path.clone()).or_default();
        total -= log.bytes;
        if log.update(&path).is_err() {
            cache.remove(&path);
            skipped += 1;
            continue;
        }
        total += log.bytes;
        let cwd = if log.folder.is_empty() {
            folder
        } else {
            log.folder.trim_end_matches('/')
        };
        if (folder.is_empty() || cwd == folder)
            && let Some((user, snippet, hits)) = log.hit(&needle)
        {
            out.push(
                json!({"id": id_of(&path), "folder": cwd, "agent":agent, "branch":log.branch,
                "modified":modified, "user":user, "snippet":snippet,"hits":hits}),
            );
        }
        if total > 32 * 1024 * 1024 || cache.len() > 2048 {
            cache.clear();
            total = 0;
        }
        if out.len() == 101 {
            break;
        }
    }
    let more = out.len() > 100;
    out.truncate(100);
    json!({"items":out, "more":more,"skipped":skipped})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn closed_log_matches_inside_an_answer_and_extends_without_replaying() {
        let path = std::env::temp_dir().join(format!("finch-search-{}.jsonl", std::process::id()));
        let mut f = std::fs::File::create(&path).unwrap();
        let rec = |s: &str| {
            json!({"type":"assistant","cwd":"/work","message":{"parts":[{"text":s},{"text":"secret", "thought":true},{"functionResponse":{"output":"secret"}}]}}).to_string()
        };
        writeln!(f, "{}", rec("Первая строка")).unwrap();
        writeln!(
            f,
            "{}",
            rec(&format!("{} Ошибка src/main.rs:50", "я".repeat(700)))
        )
        .unwrap();
        let next = rec("Ошибка номер два");
        write!(f, "{}", &next[..6]).unwrap();
        let mut log = Log::default();
        log.update(&path).unwrap();
        assert_eq!(log.folder, "/work");
        assert!(log.hit("secret").is_none());
        assert!(log.hit("ошибка src/main.rs").unwrap().1.contains("Ошибка"));
        writeln!(f, "{}", &next[6..]).unwrap();
        log.update(&path).unwrap();
        assert_eq!(log.hit("ошибка").unwrap().2, 2);
        std::fs::write(&path, rec("other")).unwrap();
        log.update(&path).unwrap();
        assert!(log.hit("ошибка").is_none());
        std::fs::remove_file(path).unwrap();
    }
}
