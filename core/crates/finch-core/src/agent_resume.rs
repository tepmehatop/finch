//! Kept terminals without an OSC 7577 command. Recover the agent in the
//! interactive shell that can find it. A Finch launch survives even when
//! the last foreground sample is missing or only shows a wrapper.

use crate::foreground::Foreground;
use crate::platform::{self, ProcessState};
use crate::terminals::Terminal;
use std::path::Path;

fn name(word: &str) -> &str {
    word.rsplit(['/', '\\']).next().unwrap_or(word)
}

fn runtime(word: &str) -> bool {
    matches!(name(word), "node" | "nodejs" | "bun" | "deno")
}

fn family(word: &str) -> bool {
    matches!(name(word), "gigacode" | "gigacode-qa" | "gigacode-cli" | "gcli" | "qwen" | "qwen-code")
}

/// Only the fixed positional wrappers used by unix_agent_argv, never an
/// arbitrary shell line containing the word "gigacode".
fn launch(t: &Terminal) -> Option<(&[String], usize)> {
    let [_, flags, script, _, command @ ..] = t.argv.as_slice() else { return None };
    if t.agent_exited
        || !matches!(flags.as_str(), "-ic" | "-lic")
        || !matches!(
            script.as_str(),
            r#""$@"; exec "$0" -i"#
                | r#""$@"; exec "$0" -li"#
                | "command $argv[2..]; exec $argv[1] -i"
                | "command $argv[2..]; exec $argv[1] -li"
        )
    {
        return None;
    }
    let prefix = match command {
        [env, marker, ..]
            if env == "env" && (marker.starts_with("FINCH_TASK=") || marker.starts_with("FINCH_RUN=")) =>
        {
            2
        }
        _ => 0,
    };
    let program = command.get(prefix)?;
    if family(program) {
        Some((command, prefix + 1))
    } else if runtime(program) && command.get(prefix + 1)?.split('/').any(|p| family(p.trim_start_matches('.'))) {
        Some((command, prefix + 2))
    } else {
        None
    }
}

pub(crate) fn tracking(t: &Terminal) -> bool {
    launch(t).is_some() || crate::title_status::app(t).is_some()
}

/// Preserve launch options, never replay a task. A session observed after
/// /clear or /resume supersedes the one the user originally selected.
fn continued(command: &[String], prefix: usize, session: Option<&str>) -> Vec<String> {
    let mut out = command[..prefix].to_vec();
    let mut selected = None;
    let mut slash = false;
    let mut args = command[prefix..].iter();
    while let Some(arg) = args.next() {
        let (flag, value) = arg.split_once('=').map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
        let mut take = || value.or_else(|| args.next().map(String::as_str));
        match flag {
            "--" => break,
            "--continue" | "-c" => (),
            "--resume" | "-r" | "--session-id" => selected = take(),
            "-i" | "--prompt-interactive" | "-p" | "--prompt" => {
                if let Some(id) = take().and_then(|s| s.strip_prefix("/resume ")) {
                    slash = true;
                    selected = Some(id);
                }
            }
            // 0.8.0 appended the initial task as a bare argument, including
            // the slash command used by older builds without --resume.
            _ if arg.starts_with("/resume ") => {
                slash = true;
                selected = arg.strip_prefix("/resume ");
            }
            _ if !arg.starts_with('-') => {
                // Keep option values (e.g. -m Max), never a positional prompt.
                if out.len() > prefix
                    && out.last().is_some_and(|prev| {
                        prev.starts_with('-')
                            && !prev.contains('=')
                            && !matches!(prev.as_str(), "--yolo" | "-y" | "--debug" | "-d" | "--sandbox" | "-s")
                    })
                {
                    out.push(arg.clone());
                }
            }
            _ => out.push(arg.clone()),
        }
    }
    match session.or(selected).filter(|s| valid_id(s)) {
        Some(id) if slash => out.extend(["-i".into(), format!("/resume {id}")]),
        Some(id) => out.extend(["--resume".into(), id.to_owned()]),
        None => out.push("--continue".into()),
    }
    out
}

fn foreground_command(fg: &Foreground, title: &str, session: Option<&str>) -> Option<Vec<String>> {
    let first = fg.argv.first().map(String::as_str).unwrap_or(&fg.name);
    let script = runtime(first) || matches!(name(first), "bash" | "sh" | "zsh");
    let program = if script { fg.argv.get(1)?.as_str() } else { first };
    for word in [&fg.name[..], program] {
        let base = name(word).to_ascii_lowercase();
        if base == "claude" || base.starts_with("claude-") || base == "claude.js" {
            return Some(vec!["claude".into(), "--continue".into()]);
        }
        if base == "codex" || base.starts_with("codex-") || base == "codex.js" {
            return Some(vec!["codex".into(), "resume".into(), "--last".into()]);
        }
    }
    let app = crate::title_status::app_for(fg, title)?;
    // A title alone must never turn an unrelated command into shell code.
    if !fg.argv.is_empty()
        && (family(program)
            || (runtime(first) && program.split('/').any(|p| family(p.trim_start_matches('.'))))
            || (name(program) == "gc" && session.is_some()))
    {
        return Some(continued(&fg.argv, 1 + usize::from(script), session));
    }
    session.map(|id| continued(&[app.into()], 1, Some(id)))
}

pub fn argv(t: &Terminal, shell: &[String], fallback_shell: bool) -> Option<Vec<String>> {
    let fg = t.foreground.as_ref().or(t.lost_foreground.as_ref());
    if fg.is_some_and(crate::foreground::shell_root) {
        return None;
    }
    let session = t.agent_session.as_deref();
    let command = match launch(t) {
        Some((cmd, prefix)) => continued(cmd, prefix, session),
        None => foreground_command(fg?, &t.title, session)?,
    };
    // Desktop launchers sometimes omit SHELL. Only reuse a standard shell,
    // never an arbitrary saved executable or the original shell script.
    if cfg!(unix)
        && fallback_shell
        && let Some(previous) = t.argv.first()
        && matches!(
            previous.as_str(),
            "/bin/bash" | "/usr/bin/bash" | "/bin/zsh" | "/usr/bin/zsh" | "/usr/bin/fish" | "/bin/fish"
        )
        && Path::new(previous).is_file()
    {
        return platform::agent_shell(std::slice::from_ref(previous), command);
    }
    platform::agent_shell(shell, command)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn read_session(path: &Path, pid: u32, started: u64) -> Option<String> {
    // Ignore stale files left by a previous process with a recycled PID.
    let meta = path.metadata().ok()?;
    let mtime = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    if !meta.is_file() || meta.len() > 65536 || mtime + 2000 < u128::from(started) {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if data.get("pid").is_some_and(|p| p.as_u64() != Some(pid.into())) {
        return None;
    }
    let id = data.get("sessionId")?.as_str()?;
    valid_id(id).then(|| id.to_owned())
}

/// A wrapper may own the foreground process group while a child owns the
/// session. Prefer the nearest live owner. Never pair sessions by folder.
fn distance(mut pid: u32, root: u32) -> Option<usize> {
    for depth in 1..=8 {
        let ProcessState::Alive(p) = platform::resume_process(pid) else { return None };
        if p.parent == root {
            return Some(depth);
        }
        if p.parent <= 1 {
            break;
        }
        pid = p.parent;
    }
    None
}

pub(crate) fn session_of(pid: u32, started: u64) -> Option<String> {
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
    let mut best = None;
    let mut nearest = usize::MAX;
    for base in bases {
        let sessions = base.join("sessions");
        if let Some(id) = read_session(&sessions.join(format!("{pid}.json")), pid, started) {
            return Some(id);
        }
        for file in std::fs::read_dir(sessions).into_iter().flatten().flatten() {
            let path = file.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Some(owner) = path.file_stem().and_then(|s| s.to_str()?.parse().ok()) else { continue };
            if owner != pid
                && let Some(id) = read_session(&path, owner, started)
                && let Some(depth) = distance(owner, pid)
                && depth <= nearest
            {
                best = (depth < nearest).then_some(id);
                nearest = depth;
            }
        }
    }
    best
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::terminals::{NewTerminal, Registry};

    fn lost(name: &str, command: &[&str], title: &str, session: Option<&str>) -> Terminal {
        let mut r = Registry::default();
        let new = NewTerminal { argv: vec!["sh".into()], cwd: "/".into(), keep: true, ..Default::default() };
        let id = r.create(new, 0).unwrap();
        let t = r.terminals.get_mut(&id).unwrap();
        t.foreground = Some(Foreground {
            pid: 77,
            name: name.into(),
            argv: command.iter().map(|a| a.to_string()).collect(),
            cwd: "/w".into(),
            session_id: None,
        });
        t.title = title.into();
        t.agent_session = session.map(str::to_owned);
        r.finish(id, None, None, "holder_lost", 1);
        let t = r.terminals.remove(&id).unwrap();
        assert!(t.is_live() && t.foreground.is_none());
        serde_json::from_slice(&serde_json::to_vec(&t).unwrap()).unwrap()
    }

    fn resume(t: &Terminal) -> Vec<String> {
        let a = argv(t, &["/bin/zsh".into(), "-l".into()], false).unwrap();
        assert_eq!(&a[..4], ["/bin/zsh", "-lic", r#""$@"; exec "$0" -li"#, "/bin/zsh"]);
        a[4..].to_vec()
    }

    #[test]
    fn known_agents_come_back_but_other_programs_stay_shells() {
        assert_eq!(resume(&lost("claude", &["claude"], "", None)), ["claude", "--continue"]);
        assert_eq!(resume(&lost("codex", &["codex"], "", None)), ["codex", "resume", "--last"]);
        assert_eq!(resume(&lost("gigacode", &["gigacode"], "", None)), ["gigacode", "--continue"]);
        for t in [lost("vim", &["vim"], "", None), lost("sh", &["sh"], "GigaCode", Some("old"))] {
            assert!(argv(&t, &["/bin/bash".into()], false).is_none());
        }
    }

    #[test]
    fn runtime_and_title_still_identify_the_agent_after_loss() {
        let t = lost("node", &["node", "/opt/gigacode/cli.js", "-m", "Max", "--resume", "old"], "", Some("abc"));
        assert_eq!(resume(&t), ["node", "/opt/gigacode/cli.js", "-m", "Max", "--resume", "abc"]);
        let t = lost("gc", &["/opt/corp/gc", "--approval-mode", "default"], "GigaCode - autotests", Some("s1"));
        assert_eq!(resume(&t), ["/opt/corp/gc", "--approval-mode", "default", "--resume", "s1"]);
    }

    #[test]
    fn keep_the_selected_id_even_before_a_pid_file_appears() {
        let t = lost("gcli", &["gcli", "--resume=selected", "-i", "do this once"], "", None);
        assert_eq!(resume(&t), ["gcli", "--resume", "selected"]);
        let t = lost("gigacode", &["gigacode", "-i", "/resume selected"], "", None);
        assert_eq!(resume(&t), ["gigacode", "-i", "/resume selected"]);
    }

    #[test]
    fn updating_from_080_drops_a_bare_task_but_retains_the_session() {
        let t = lost("gigacode", &["gigacode", "-m", "Max", "do this once"], "", Some("saved"));
        assert_eq!(resume(&t), ["gigacode", "-m", "Max", "--resume", "saved"]);
        let t = lost("gigacode", &["gigacode", "/resume selected"], "", None);
        assert_eq!(resume(&t), ["gigacode", "-i", "/resume selected"]);
        let t = lost("gigacode", &["gigacode", "--yolo", "once"], "", Some("s"));
        assert_eq!(resume(&t), ["gigacode", "--yolo", "--resume", "s"]);
    }

    #[test]
    fn only_the_known_launch_form_can_restore_a_command_without_foreground() {
        let mut t = lost("sh", &["sh"], "", None);
        t.lost_foreground = None;
        t.argv = [
            "/bin/bash",
            "-ic",
            r#""$@"; exec "$0" -i"#,
            "/bin/bash",
            "env",
            "FINCH_TASK=c1",
            "gigacode-qa",
            "-m",
            "$(false)",
            "-i",
            "once",
            "-r",
            "s1",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(resume(&t), ["env", "FINCH_TASK=c1", "gigacode-qa", "-m", "$(false)", "--resume", "s1"]);
        t.argv[2] = "echo something".into();
        assert!(argv(&t, &["/bin/bash".into()], false).is_none());
    }
}
