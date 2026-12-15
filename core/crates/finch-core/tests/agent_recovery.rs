#![cfg(unix)]
mod common;
use common::*;
use std::fs;
use std::os::unix::fs::PermissionsExt;

// The same shell wrapper as Finch's + menu. Only interactive shells can find
// the launcher. Its child owns the session, as with a CLI behind a wrapper.
#[test]
fn two_agents_in_one_project_resume_their_own_sessions_across_reboots() {
    let mut s = Session::new();
    s.env.push(("SHELL".into(), "/bin/bash".into()));
    s.env.push(("HC_FOREGROUND_MS".into(), "50".into()));
    fs::create_dir_all(s.root.join(".gigacode/sessions")).unwrap();
    fs::write(s.root.join(".bash_profile"), ". ~/.bashrc\n").unwrap();
    fs::write(s.root.join(".bashrc"), "case $- in *i*) export PATH=\"$HOME:$PATH\";; esac\n").unwrap();
    let launcher = s.root.join("gigacode");
    fs::write(&launcher, "#!/bin/sh\nsh \"$HOME/cli\" \"$@\"\nexit $?\n").unwrap();
    fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        s.root.join("cli"),
        r#"printf '{"pid":%s,"sessionId":"chat-%s"}' "$$" "$HC_TERMINAL_ID" > "$HOME/.gigacode/sessions/$$.json"
printf 'started <%s>\n' "$*"
read line
if [ "$line" = switch ]; then
    printf '{"pid":%s,"sessionId":"new-%s"}' "$$" "$HC_TERMINAL_ID" > "$HOME/.gigacode/sessions/$$.json"
    read line
fi
"#,
    )
    .unwrap();
    let open = || {
        run(
            &s,
            &[
                "--keep",
                "--cwd",
                s.root.to_str().unwrap(),
                "/bin/bash",
                "-ic",
                r#""$@"; exec "$0" -i"#,
                "/bin/bash",
                "gigacode",
                "-m",
                "test",
                "-i",
                "once",
            ],
        )
    };
    let tabs = [open(), open()];
    for t in &tabs {
        wait_until("first task", || text(&s, t).contains("started <-m test -i once>"));
    }
    for (signal, prefix) in [(libc::SIGKILL, "chat"), (libc::SIGTERM, "new")] {
        if prefix == "new" {
            for t in &tabs {
                s.json(&["send", t, "switch"]);
            }
        }
        wait_until("both session ids persisted before shutdown", || {
            let bytes = fs::read(s.root.join("state/finch-core/test/terminals.json")).unwrap();
            let reg: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            tabs.iter().all(|t| reg["terminals"][&t[1..]]["agent_session"] == format!("{prefix}-{t}"))
        });
        for t in &tabs {
            assert_eq!(get(&s, t)["foreground"]["session_id"], format!("{prefix}-{t}"));
        }
        let status = s.json(&["server", "status"]);
        unsafe { libc::kill(status["pid"].as_i64().unwrap() as i32, signal) };
        wait_until("core gone", || !s.connect_ok());
        unsafe { libc::kill(status["holder"]["pid"].as_i64().unwrap() as i32, libc::SIGKILL) };
        // A new desktop login may start Finch without the previous SHELL.
        s.env.retain(|(name, _)| name != "SHELL");
        for t in &tabs {
            let expected = format!("started <-m test --resume {prefix}-{t}>");
            wait_until("same session, no replay of the first task", || text(&s, t).contains(&expected));
        }
    }

    // An intentional exit must disarm even the original Finch launcher.
    let t = &tabs[0];
    s.json(&["send", t, "quit"]);
    wait_until("agent returned to shell", || {
        let term = get(&s, t);
        term["pid"].is_number() && term["foreground"]["pid"] == term["pid"]
    });
    s.json(&["server", "stop"]);
    wait_until("replacement shell", || get(&s, t)["pid"].is_number());
    s.json(&["send", t, "echo shell-$((6*7))"]);
    wait_until("no resurrection", || text(&s, t).contains("shell-42"));
    assert!(!text(&s, t).contains("started <"));
}

// Regression for 0.8.0: even a persisted ID was useless once finish()
// cleared the foreground. A reboot also removes the agent's PID file.
#[test]
fn a_manually_started_agent_survives_without_its_runtime_files() {
    let mut s = Session::new();
    s.env.push(("SHELL".into(), "/bin/bash".into()));
    s.env.push(("HC_FOREGROUND_MS".into(), "50".into()));
    let dir = s.root.join(".gigacode/sessions");
    fs::create_dir_all(&dir).unwrap();
    let cli = s.root.join("gigacode");
    fs::write(
        &cli,
        r#"#!/bin/sh
printf '{"pid":%s,"sessionId":"exact-id"}' "$$" > "$HOME/.gigacode/sessions/$$.json"
printf 'ready <%s>\n' "$*"
read line
"#,
    )
    .unwrap();
    fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
    let t = run(&s, &["--keep", "/bin/bash", "-i"]);
    s.json(&["send", &t, cli.to_str().unwrap()]);
    wait_until("the agent writes its session", || text(&s, &t).contains("ready <>"));
    wait_until("exact ID on disk", || {
        let bytes = fs::read(s.root.join("state/finch-core/test/terminals.json")).unwrap();
        let reg: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        reg["terminals"][&t[1..]]["agent_session"] == "exact-id"
    });
    let status = s.json(&["server", "status"]);
    unsafe { libc::kill(status["pid"].as_i64().unwrap() as i32, libc::SIGKILL) };
    wait_until("core stopped", || !s.connect_ok());
    unsafe { libc::kill(status["holder"]["pid"].as_i64().unwrap() as i32, libc::SIGKILL) };
    fs::remove_dir_all(dir).unwrap();
    wait_until("same agent from persisted ID", || text(&s, &t).contains("ready <--resume exact-id>"));
}
