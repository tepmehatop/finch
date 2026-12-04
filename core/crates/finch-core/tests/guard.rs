//! Finch project guard through a real core: a terminal in a guarded project gets the
//! variables (new, and recovered after a stop), others don't, and other terminals can't
//! type commands into it.
#![cfg(any(target_os = "linux", target_os = "macos"))]
mod common;
use common::*;
use serde_json::json;
use std::path::PathBuf;

/// A session whose app home is its own, with project `qa` (asking for a guard) and `other`.
fn session() -> (Session, PathBuf, PathBuf) {
    let mut s = Session::new();
    s.env.push(("FINCH_APP_HOME".into(), s.root.join("app").display().to_string()));
    let qa = s.root.join("qa");
    std::fs::create_dir_all(qa.join(".finch")).unwrap();
    std::fs::create_dir_all(qa.join(".qa-sdd/guard")).unwrap();
    std::fs::create_dir_all(s.root.join("other")).unwrap();
    std::fs::write(
        qa.join(".qa-sdd/guard/gigacode-settings.json"),
        r#"{ "disableAllHooks": false, "hooks": { "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "true" }] }] } }"#,
    )
    .unwrap();
    std::fs::write(
        qa.join(".finch/guard.json"),
        json!({
            "version": 1, "id": "qa-test", "title": "Test guard",
            "settings": ".qa-sdd/guard/gigacode-settings.json",
            "settings_env": ["GIGACODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_SETTINGS_PATH"],
            "pin": [".finch/guard.json", ".qa-sdd/guard/**"],
            "env": { "QWEN_CODE_SAFE_MODE": "0" }, "required": true,
            "finch": { "permissions": "manual", "peer_commands": "block", "peer_command_regex": "^\\s*/" }
        })
        .to_string(),
    )
    .unwrap();
    let qa = std::fs::canonicalize(qa).unwrap();
    let other = std::fs::canonicalize(s.root.join("other")).unwrap();
    (s, qa, other)
}

fn approve(s: &Session, qa: &std::path::Path) {
    s.json(&["server", "start"]);
    let mut conn = s.connect();
    let r = conn.call(1, "guard.approve", json!({ "root": qa }));
    assert!(r["result"]["hash"].as_str().unwrap().starts_with("sha256:"), "{r}");
}

const SHOW: &str = "printf 'guard:%s:%s:%s\\n' \"${FINCH_GUARD-}\" \"${QWEN_CODE_SYSTEM_SETTINGS_PATH-}\" \"${QWEN_CODE_SAFE_MODE-}\"";

#[test]
fn _11_a_terminal_in_the_project_gets_the_guard_and_one_elsewhere_does_not() {
    let (s, qa, other) = session();
    // Undecided: a label, no variables.
    let t = run(&s, &["--cwd", qa.to_str().unwrap(), "sh", "-c", &format!("{SHOW}; exec sleep 100")]);
    wait_until("printed", || text(&s, &t).contains("guard:"));
    assert!(text(&s, &t).contains("guard:::"), "{}", text(&s, &t));
    assert_eq!(get(&s, &t)["labels"]["finch.guard"], "pending:qa-test");
    let ls = s.json(&["guard", "ls"]);
    assert_eq!(ls["projects"][0]["state"], "pending", "{ls}");

    approve(&s, &qa);
    let t = run(&s, &["--cwd", qa.to_str().unwrap(), "sh", "-c", &format!("{SHOW}; exec sleep 100")]);
    wait_until("printed", || text(&s, &t).contains("guard:"));
    let shown = text(&s, &t);
    assert!(shown.contains("guard:qa-test:") && shown.contains(".settings.json:0"), "{shown}");
    let r = get(&s, &t);
    assert_eq!(r["labels"]["finch.guard"], "on:qa-test");
    assert_eq!(r["guard"]["id"], "qa-test");
    assert_eq!(r["guard"]["permissions"], "manual");

    let elsewhere = run(&s, &["--cwd", other.to_str().unwrap(), "sh", "-c", &format!("{SHOW}; exec sleep 100")]);
    wait_until("printed", || text(&s, &elsewhere).contains("guard:"));
    assert!(text(&s, &elsewhere).contains("guard:::"), "{}", text(&s, &elsewhere));
    assert!(get(&s, &elsewhere)["labels"].get("finch.guard").is_none());
    assert!(get(&s, &elsewhere).get("guard").is_none());

    // The label is the core's: nobody sets or clears it.
    let (_, err) = s.err(&["label", &t, "finch.guard="]);
    assert_eq!(err["error"]["kind"], "invalid_params", "{err}");
    assert_eq!(s.json(&["guard", "ls"])["projects"][0]["terminals"], json!([t]));
}

#[test]
fn _12_a_recovered_terminal_in_the_project_is_guarded_again() {
    let (mut s, qa, _) = session();
    s.env.push(("HC_FOREGROUND_MS".into(), "30".into()));
    approve(&s, &qa);
    let t = run(&s, &["--keep", "--cwd", qa.to_str().unwrap()]);
    wait_until("folder observed", || get(&s, &t)["foreground"]["cwd"] == qa.display().to_string());
    s.json(&["server", "stop"]);
    wait_until("recovered", || get(&s, &t)["pid"].is_number());
    assert_eq!(get(&s, &t)["labels"]["finch.guard"], "on:qa-test");
    s.json(&["send", &t, SHOW]);
    wait_until("guarded again", || text(&s, &t).contains("guard:qa-test:"));
}

#[test]
fn _13_other_terminals_cannot_type_commands_into_a_guarded_one() {
    let (s, qa, other) = session();
    approve(&s, &qa);
    let guarded = run(&s, &["--cwd", qa.to_str().unwrap(), "sh"]);
    wait_until("shell", || get(&s, &guarded)["pid"].is_number());
    let from_terminal = |line: &str| {
        let line = line.replace("hc ", &format!("{} ", s.bin.display()));
        let r = s.json(&["run", "--cwd", other.to_str().unwrap(), "sh", "-c", &line]);
        r["output"].as_str().unwrap_or_default().to_owned()
    };
    // A command: refused, with or without the sender's own name, and to itself too.
    let out = from_terminal(&format!("hc send {guarded} '/qa:start x' 2>&1; echo code=$?"));
    assert!(out.contains("project guard") && out.contains("code=1"), "{out}");
    let out = from_terminal(&format!("env -u HC_TERMINAL_ID hc send {guarded} '/qa:start x' 2>&1; echo code=$?"));
    assert!(out.contains("project guard") && out.contains("code=1"), "{out}");
    let out = from_terminal(&format!("hc keys {guarded} / q 2>&1; echo code=$?"));
    assert!(out.contains("project guard") && out.contains("code=1"), "{out}");
    // Plain text and named keys: delivered.
    let out = from_terminal(&format!("hc send {guarded} 'echo from-peer' 2>&1; echo code=$?"));
    assert!(out.contains("code=0"), "{out}");
    wait_until("delivered", || text(&s, &guarded).contains("from-peer"));
    let out = from_terminal(&format!("hc keys {guarded} enter 2>&1; echo code=$?"));
    assert!(out.contains("code=0"), "{out}");
    // A person, through the app (not from a terminal): delivered.
    s.json(&["send", &guarded, "/qa-from-person"]);
    wait_until("the person's command arrived", || text(&s, &guarded).contains("/qa-from-person"));
}
