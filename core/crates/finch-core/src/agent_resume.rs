//! Finch: kept terminals bring their agent back after a reboot or a core crash.
//!
//! A program that speaks OSC 7501/7577 says how to resume itself; coding agents
//! don't. When a lost kept terminal was last running one of these agents (its
//! saved foreground), recovery starts the agent again in the same folder and
//! leaves the person's shell when it exits.
//!
//! GigaCode CLI (and Qwen Code, its base) comes back in the very session it was
//! in: the core notes the session a running agent writes (`<base>/sessions/<pid>.json`,
//! `note_session`) and recovery runs `--resume <id>`; `--continue` (the folder's
//! latest session) only when no session was noted. It is known the way the status
//! knows it (title_status.rs): by its name, the script a runtime runs, or the title
//! it sets, so a GigaCode started through a wrapper or packed in one file comes back too.

use crate::foreground::Foreground;
use crate::terminals::Terminal;

/// The agents known by their process name and how each continues its latest session.
const AGENTS: &[(&str, &str)] = &[
    ("claude", "claude --continue"),
    ("gigacode-qa", "gigacode-qa --continue"),
    ("gigacode", "gigacode --continue"),
    ("qwen", "qwen --continue"),
    ("codex", "codex resume --last"),
];

/// Flags that pick a session; dropped from the old command before ours is added.
const SESSION_FLAGS: &[&str] = &["--resume", "-r", "--session-id"];
const SESSION_SWITCHES: &[&str] = &["--continue", "-c"];

/// Which known agent ran in the foreground: by process name, or the script a
/// runtime (node) was running.
fn agent(fg: &Foreground) -> Option<&'static str> {
    let words = std::iter::once(fg.name.as_str()).chain(fg.argv.iter().take(3).map(String::as_str));
    for word in words {
        let base = word.rsplit(['/', '\\']).next().unwrap_or(word).to_ascii_lowercase();
        for (name, command) in AGENTS {
            if base == *name || base.starts_with(&format!("{name}-")) || base.starts_with(&format!("{name}.")) {
                return Some(command);
            }
        }
    }
    None
}

fn quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c)) {
        s.to_owned()
    } else {
        format!("'{}'", s.replace('\'', r"'\''"))
    }
}

fn is_runtime(word: &str) -> bool {
    let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
    matches!(base, "node" | "nodejs" | "bun" | "deno")
}

/// The agent's own arguments (model, approval mode, …) without the ones that picked a session.
fn own_args(fg: &Foreground) -> Vec<String> {
    let skip = if fg.argv.first().is_some_and(|a| is_runtime(a)) { 2 } else { 1 };
    let mut out = Vec::new();
    let mut it = fg.argv.iter().skip(skip);
    while let Some(a) = it.next() {
        if SESSION_SWITCHES.contains(&a.as_str()) {
            continue;
        }
        if SESSION_FLAGS.contains(&a.as_str()) {
            it.next();
            continue;
        }
        if SESSION_FLAGS.iter().any(|f| a.starts_with(&format!("{f}="))) {
            continue;
        }
        out.push(a.clone());
    }
    out
}

/// The shell command that brings a GigaCode / Qwen Code agent back in its session:
/// the app's own command when the shell has it (a wrapper keeps its setup), else the
/// very program that ran.
fn gigacode_family(app: &str, fg: &Foreground, session: Option<&str>) -> String {
    let mut args: Vec<String> = own_args(fg);
    match session {
        Some(id) => args.extend(["--resume".to_owned(), id.to_owned()]),
        None => args.push("--continue".to_owned()),
    }
    let args = args.iter().map(|a| quote(a)).collect::<Vec<_>>().join(" ");
    let took = if fg.argv.first().is_some_and(|a| is_runtime(a)) { 2 } else { 1 };
    let program: Vec<String> = fg.argv.iter().take(took).map(|a| quote(a)).collect();
    let program = if program.is_empty() { quote(app) } else { program.join(" ") };
    let app = quote(app);
    format!("if command -v {app} >/dev/null 2>&1; then {app} {args}; else {program} {args}; fi")
}

/// The argv that resumes the agent through the person's shell, or None.
pub fn argv(t: &Terminal, shell: &[String]) -> Option<Vec<String>> {
    if cfg!(windows) {
        return None;
    }
    let fg = t.foreground.as_ref().or(t.lost_foreground.as_ref())?;
    let sh = shell.first()?.clone();
    let family = crate::title_status::app(t).or_else(|| {
        t.status.as_ref().and_then(|s| match s.app.as_str() {
            "gigacode" => Some("gigacode"),
            "gigacode-qa" => Some("gigacode-qa"),
            "qwen" | "qwen-code" => Some("qwen"),
            _ => None,
        })
    });
    // Finch: a lost program's status is gone; its name still tells the family, and the
    // family's command falls back to the very program that ran when the name isn't on PATH.
    let family = family.or_else(|| match agent(fg)?.split(' ').next()? {
        "gigacode" => Some("gigacode"),
        "gigacode-qa" => Some("gigacode-qa"),
        "qwen" => Some("qwen"),
        _ => None,
    });
    let command = match family {
        Some(app) => gigacode_family(app, fg, t.agent_session.as_deref()),
        None => agent(fg)?.to_owned(),
    };
    Some(vec![sh.clone(), "-lc".into(), format!("{command}; exec {} -l", quote(&sh))])
}

/// The session the agent with process `pid` (or a program it started) writes now, from
/// GigaCode's / Qwen Code's `<base>/sessions/<pid>.json`.
pub fn session_of(pid: i32) -> Option<String> {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from)?;
    let mut bases = vec![home.join(".gigacode")];
    if let Ok(dir) = std::fs::read_dir(&home) {
        for e in dir.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if (n.starts_with(".giga") || n.starts_with(".gc")) && n != ".gigacode" {
                bases.push(e.path());
            }
        }
    }
    bases.push(home.join(".qwen"));
    for base in bases {
        let Ok(text) = std::fs::read_to_string(base.join("sessions").join(format!("{pid}.json"))) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        if let Some(id) = v.get("sessionId").and_then(|s| s.as_str()).filter(|s| !s.is_empty() && !s.contains(['/', '\\', ' ']))
        {
            return Some(id.to_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn term(fg_name: &str, argv: &[&str]) -> Terminal {
        let mut r = crate::terminals::Registry::default();
        let new = crate::terminals::NewTerminal { argv: vec!["sh".into()], cwd: "/".into(), ..Default::default() };
        let id = r.create(new, 0).unwrap();
        let mut t = r.terminals.remove(&id).unwrap();
        t.foreground = Some(Foreground { pid: 77, name: fg_name.into(), argv: argv.iter().map(|a| a.to_string()).collect(), cwd: "/".into() });
        t
    }

    #[test]
    fn known_agents_come_back_with_their_session() {
        let shell = vec!["/bin/zsh".to_string(), "-l".to_string()];
        let a = argv(&term("claude", &["claude"]), &shell).unwrap();
        assert_eq!(a, ["/bin/zsh", "-lc", "claude --continue; exec /bin/zsh -l"]);
        let t = term("vim", &["vim"]);
        assert!(argv(&t, &shell).is_none());
        let mut none = term("vim", &["vim"]);
        none.foreground = None;
        assert!(argv(&none, &shell).is_none());
    }

    #[test]
    fn gigacode_comes_back_in_its_own_session_with_its_own_arguments() {
        let shell = vec!["/bin/zsh".to_string()];
        let mut t = term("node", &["node", "/opt/gigacode/cli.js", "-m", "GigaCode-Max", "--resume", "old"]);
        t.agent_session = Some("abc-123".into());
        let a = argv(&t, &shell).unwrap();
        assert_eq!(
            a[2],
            "if command -v gigacode >/dev/null 2>&1; then gigacode -m GigaCode-Max --resume abc-123; \
             else node /opt/gigacode/cli.js -m GigaCode-Max --resume abc-123; fi; exec /bin/zsh -l"
        );
        // No session noted: its folder's latest.
        t.agent_session = None;
        assert!(argv(&t, &shell).unwrap()[2].contains("gigacode -m GigaCode-Max --continue;"));
    }

    #[test]
    fn a_wrapped_gigacode_known_by_its_title_comes_back_too() {
        let shell = vec!["/bin/bash".to_string()];
        let mut t = term("gc", &["/opt/corp/bin/gc", "--approval-mode", "default"]);
        assert!(argv(&t, &shell).is_none(), "an unknown program stays a shell");
        t.title = "GigaCode - autotests".into();
        t.agent_session = Some("s1".into());
        let a = argv(&t, &shell).unwrap();
        assert!(a[2].contains("then gigacode --approval-mode default --resume s1; else /opt/corp/bin/gc --approval-mode default --resume s1; fi"), "{}", a[2]);
    }

    #[test]
    fn a_lost_kept_agent_is_resumed_from_what_ran_in_front() {
        let mut reg = crate::terminals::Registry::default();
        let new = crate::terminals::NewTerminal { argv: vec!["zsh".into()], cwd: "/".into(), keep: true, ..Default::default() };
        let id = reg.create(new, 0).unwrap();
        let t = reg.terminals.get_mut(&id).unwrap();
        t.foreground = Some(Foreground { pid: 77, name: "gigacode".into(), argv: vec!["gigacode".into()], cwd: "/w".into() });
        reg.finish(id, None, None, "holder_lost", 1);
        let t = &reg.terminals[&id];
        assert!(t.is_live() && t.foreground.is_none());
        let argv = argv(t, &["/bin/zsh".to_owned()]).expect("the agent comes back");
        assert!(argv[2].contains("then gigacode --continue; else gigacode --continue"), "{argv:?}");
    }
}
