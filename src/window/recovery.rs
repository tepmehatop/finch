//! Per-window checkpoint, independent of the core's PTY lifecycle. A session
//! belongs to a pane only after its process has confirmed the native ID.
use super::*;
use crate::mirror::{Document, View};
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    terminal: String,
    tab: String,
    space: String,
    label: String,
    folder: String,
    agent: String,
    id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Snapshot {
    at: u64,
    layout: String,
    document: Document,
    view: View,
    sessions: Vec<Session>,
}

#[derive(Default)]
pub(super) struct Recovery {
    previous: Option<Snapshot>,
    last: String,
    pending: HashMap<String, Instant>,
    attempted: HashSet<String>,
    launching: HashMap<(String, String), (String, Instant)>,
    started: bool,
}

fn allowed(key: &str) -> bool {
    matches!(key, "gigacode" | "gigacode-qa" | "gcli" | "gigacode-cli")
        || (!crate::edition::CLOSED && matches!(key, "qwen" | "qwen-code"))
}

pub(super) fn agent_key(record: &Value) -> Option<&str> {
    let fg = &record["foreground"];
    for key in [
        record["program"]["key"].as_str(),
        record["report"]["app"].as_str(),
        fg["name"].as_str(),
    ]
    .into_iter()
    .flatten()
    {
        if allowed(key) {
            return Some(key);
        }
    }
    if record["program"]["shell"] == true
        && fg["pid"] == record["pid"]
        && fg["session_id"].is_null()
    {
        return None;
    }
    for arg in fg["argv"]
        .as_array()
        .into_iter()
        .flatten()
        .take(4)
        .filter_map(Value::as_str)
    {
        let base = arg.rsplit('/').next().unwrap_or(arg);
        if allowed(base) {
            return Some(base);
        }
    }
    fg["session_id"].as_str().map(|_| "gigacode")
}

fn folder(r: &Value) -> Option<&str> {
    r["foreground"]["cwd"]
        .as_str()
        .or_else(|| r["cwd"].as_str())
}

fn exact<'a>(live: &'a HashMap<String, Value>, cwd: &str, id: &str) -> Option<&'a str> {
    live.iter()
        .find(|(addr, r)| {
            !addr.contains('/') && folder(r) == Some(cwd) && r["foreground"]["session_id"] == id
        })
        .map(|(k, _)| k.as_str())
}

impl Recovery {
    pub(super) fn load() -> Self {
        let read = |name| {
            std::fs::read(file(name))
                .ok()
                .and_then(|b| serde_json::from_slice::<Snapshot>(&b).ok())
        };
        let previous = read("recovery.json").or_else(|| read("recovery.previous.json"));
        Self {
            previous,
            ..Self::default()
        }
    }

    fn record(&mut self, model: &Model, layout: &str, live: &HashMap<String, Value>) {
        let document = Document::capture(model, None);
        if document.spaces.is_empty() {
            return;
        }
        let mut sessions = vec![];
        for space in model.spaces.iter().filter(|s| s.machine.is_none()) {
            for tab in &space.tabs {
                for pane in tab.root.terminals() {
                    let Some(addr) = pane.terminal() else {
                        continue;
                    };
                    let Some(r) = live.get(addr) else { return };
                    if !r["pid"].is_number() || self.pending.contains_key(addr) {
                        return;
                    }
                    let Some(key) = agent_key(r) else { continue };
                    let id = r["foreground"]["session_id"].as_str().map(str::to_owned);
                    sessions.push(Session {
                        terminal: addr.to_owned(),
                        tab: tab.id.clone(),
                        space: space.id.clone(),
                        label: Model::tab_name(space, tab),
                        folder: folder(r).unwrap_or(&space.folder).to_owned(),
                        agent: key.to_owned(),
                        id,
                    });
                }
            }
        }
        let mut snap = Snapshot {
            at: 0,
            layout: layout.to_owned(),
            document,
            view: View::capture(model),
            sessions,
        };
        let Ok(signature) = serde_json::to_string(&snap) else {
            return;
        };
        if signature == self.last {
            return;
        }
        if self.last.is_empty()
            && let Some(saved) = &self.previous
            && let Ok(text) = serde_json::to_string(saved)
        {
            write_atomic(&file("recovery.previous.json"), &text);
        }
        snap.at = model::now_ms();
        if let Ok(text) = serde_json::to_string(&snap)
            && write_atomic(&file("recovery.json"), &text)
        {
            self.last = signature;
        }
    }

    pub(super) fn report(&self, live: &HashMap<String, Value>) -> Value {
        let Some(s) = &self.previous else {
            return json!({"sessions":[],"projects":0});
        };
        let rows: Vec<_> = s
            .sessions
            .iter()
            .map(|saved| {
                let found = saved
                    .id
                    .as_deref()
                    .and_then(|id| exact(live, &saved.folder, id));
                let here = live.get(&saved.terminal);
                let mut row = json!(saved);
                row["active"] = json!(found);
                row["state"] = json!(if found.is_some() {
                    "restored"
                } else if here.is_some_and(|r| agent_key(r).is_some()) {
                    "unverified"
                } else if here.is_some() {
                    "shell"
                } else {
                    "missing"
                });
                row
            })
            .collect();
        json!({"at":s.at,"layout":s.layout,"projects":s.document.spaces.len(),"sessions":rows})
    }
}

impl AppWindow {
    // Run only for sessions active at the preceding window's last checkpoint.
    // A shell seen after an agent in THIS window is an intentional exit.
    pub(super) fn recovery_tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.draining
            || QUITTING.load(std::sync::atomic::Ordering::SeqCst)
            || !self.listed_once
            || !self.documents.get("").is_some_and(|s| s.available)
        {
            return;
        }
        let mut retry = vec![];
        let first = !self.recovery.started;
        self.recovery.started = true;
        if let Some(s) = &self.recovery.previous {
            for old in &s.sessions {
                if !first && !self.recovery.pending.contains_key(&old.terminal) {
                    continue;
                }
                let Some(id) = old.id.as_deref() else {
                    continue;
                };
                let Some(r) = self.live.get(&old.terminal) else {
                    self.recovery.pending.remove(&old.terminal);
                    continue;
                };
                if exact(&self.live, &old.folder, id).is_some()
                    || r["foreground"]["session_id"].is_string()
                    || self
                        .model
                        .space(&old.space)
                        .and_then(|s| s.tab(&old.tab))
                        .is_none()
                {
                    self.recovery.pending.remove(&old.terminal);
                    continue;
                }
                let since = self
                    .recovery
                    .pending
                    .entry(old.terminal.clone())
                    .or_insert_with(Instant::now);
                if since.elapsed() < Duration::from_secs(3) {
                    continue;
                }
                let shell = r["pid"].is_number()
                    && r["pid"] == r["foreground"]["pid"]
                    && r["program"]["shell"] == true
                    && r["labels"]["finch.tab"] == old.tab
                    && folder(r) == Some(&old.folder);
                if shell || since.elapsed() >= Duration::from_secs(8) {
                    self.recovery.pending.remove(&old.terminal);
                    if shell && self.recovery.attempted.insert(old.terminal.clone()) {
                        retry.push(old.clone());
                    }
                }
            }
        }
        for old in retry {
            let focus = self.model.active_tab().is_some_and(|t| t.id == old.tab);
            let result = self.open_session(
                &old.folder,
                old.id.as_deref().unwrap(),
                &old.agent,
                Some(&old.space),
                focus,
                window,
            );
            if let Ok(v) = result {
                if v["created"] == true
                    && self
                        .model
                        .tab(&old.tab)
                        .is_some_and(|t| t.root.panes().len() == 1)
                {
                    self.model.settle(&old.tab, model::now_ms());
                }
                self.sync(window, cx);
            }
        }
        if self.drag.is_none() && self.recovery.pending.is_empty() {
            self.recovery
                .record(&self.model, &self.layout_name, &self.live);
        }
        let status = self.recovery.report(&self.live);
        if mods::publish_recovery(status) {
            self.refresh_snapshot_mods(cx);
        }
    }

    pub(super) fn open_session(
        &mut self,
        cwd: &str,
        id: &str,
        agent: &str,
        space: Option<&str>,
        focus: bool,
        window: &Window,
    ) -> Result<Value, String> {
        if !allowed(agent)
            || id.is_empty()
            || id.len() > 256
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return Err("Unknown agent or invalid session ID".into());
        }
        self.require_document(None)?;
        let key = (cwd.to_owned(), id.to_owned());
        self.recovery
            .launching
            .retain(|_, (_, time)| time.elapsed() < Duration::from_secs(12));
        if let Some(addr) = exact(&self.live, cwd, id)
            .map(str::to_owned)
            .or_else(|| self.recovery.launching.get(&key).map(|x| x.0.clone()))
        {
            if focus && let Some(pane) = self.model.pane_of(&addr) {
                self.model.focus_pane(&pane);
            }
            return Ok(json!({"terminal":addr,"created":false}));
        }
        if !std::path::Path::new(cwd).is_absolute() || !std::path::Path::new(cwd).is_dir() {
            return Err("The session folder is unavailable".into());
        }
        let target = self
            .model
            .spaces
            .iter()
            .filter(|s| s.machine.is_none())
            .find(|s| Some(s.id.as_str()) == space)
            .or_else(|| {
                self.model
                    .spaces
                    .iter()
                    .find(|s| s.machine.is_none() && s.folder == cwd)
            })
            .map(|s| s.id.clone());
        let cmd = Some(vec![agent.to_owned(), "--resume".into(), id.to_owned()]);
        let mut r = if let Some(space) = target {
            self.new_tab(
                Some(space),
                agent,
                Some(cwd.to_owned()),
                cmd,
                None,
                focus,
                window,
            )?
        } else {
            self.new_space(
                "",
                Some(cwd.to_owned()),
                Some(agent),
                cmd,
                None,
                None,
                focus,
                window,
            )?
        };
        if let Some(addr) = r["terminal"].as_str() {
            self.recovery
                .launching
                .insert(key, (addr.to_owned(), Instant::now()));
        }
        r["created"] = true.into();
        Ok(r)
    }

    /// Merge previous local tabs back without killing or overwriting new work.
    pub(super) fn restore_previous(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        self.require_document(None)?;
        let saved = self.recovery.previous.clone().ok_or("No previous layout")?;
        let mut previous = Model::default();
        saved.document.replace(&mut previous, None);
        saved.view.apply(&mut previous);
        let mut restored = 0;
        let mut skipped = 0;
        for mut space in previous.spaces {
            let tabs = std::mem::take(&mut space.tabs);
            let sid = space.id.clone();
            for (index, mut tab) in tabs.into_iter().enumerate() {
                let existing = self.model.tab(&tab.id);
                let mut addresses = tab
                    .root
                    .terminals()
                    .into_iter()
                    .filter_map(|p| Some((p.id.clone(), p.terminal()?.to_owned())))
                    .collect::<Vec<_>>();
                if let Some(current) = existing {
                    // Never discard a pane added after this snapshot.
                    if current
                        .root
                        .panes()
                        .iter()
                        .any(|p| tab.root.find(&p.id).is_none())
                    {
                        skipped += 1;
                        continue;
                    }
                    for (pane, addr) in &mut addresses {
                        if let Some(now) = current.root.find(pane).and_then(Node::terminal) {
                            *addr = now.to_owned();
                        }
                    }
                }
                if !std::path::Path::new(&space.folder).is_dir() {
                    skipped += 1;
                    continue;
                }
                let mut conflict = false;
                for (pane, addr) in &addresses {
                    if self.model.pane_of(addr).is_some_and(|id| id != *pane)
                        || saved
                            .sessions
                            .iter()
                            .find(|s| s.terminal == *addr)
                            .is_some_and(|s| {
                                s.id.as_deref()
                                    .and_then(|id| exact(&self.live, &s.folder, id))
                                    .is_some_and(|found| found != addr)
                            })
                    {
                        conflict = true;
                    }
                }
                if conflict {
                    skipped += 1;
                    continue;
                }
                for (pane, addr) in addresses {
                    let address = if self.live.contains_key(&addr) || self.just_born(&addr) {
                        addr
                    } else {
                        let session = saved.sessions.iter().find(|s| s.terminal == addr);
                        let cwd = session.map_or(&space.folder, |s| &s.folder);
                        let cmd = session.filter(|s| allowed(&s.agent)).and_then(|s| {
                            Some(vec![s.agent.clone(), "--resume".into(), s.id.clone()?])
                        });
                        let argv = Self::agent_argv(cmd, None, None);
                        let size = self.initial_size(&tab.root, &pane, window);
                        self.spawn(
                            argv,
                            cwd.clone(),
                            false,
                            &sid,
                            &tab.id,
                            None,
                            size,
                            window,
                        )?
                        .0
                    };
                    if let Some(node) = tab.root.find_mut(&pane) {
                        node.kind = Kind::Block {
                            content: Content::Terminal { terminal: address },
                        };
                    }
                }
                if self.model.space(&sid).is_none() {
                    self.model.spaces.push(space.clone());
                }
                let current = self.model.space_mut(&sid).unwrap();
                current.tabs.retain(|t| t.id != tab.id);
                current.tabs.insert(index.min(current.tabs.len()), tab);
                restored += 1;
            }
        }
        saved.view.apply_machine(&mut self.model, None);
        if self.layout_name != saved.layout {
            self.switch_layout(Some(&saved.layout), window, cx);
        }
        Ok(json!({"restored":restored,"skipped":skipped}))
    }
}
