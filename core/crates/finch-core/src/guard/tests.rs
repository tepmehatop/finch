use super::*;

struct Fixture {
    dir: PathBuf,
    paths: Paths,
    registry: PathBuf,
    root: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Fixture {
        let dir = std::env::temp_dir().join(format!("finch-guard-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("qa/.finch")).unwrap();
        std::fs::create_dir_all(dir.join("qa/.qa-sdd/guard")).unwrap();
        std::fs::create_dir_all(dir.join("qa/src/deep")).unwrap();
        std::fs::create_dir_all(dir.join("other")).unwrap();
        std::fs::create_dir_all(dir.join("state")).unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        let paths = Paths {
            socket: dir.join("s.sock"),
            holder_socket: dir.join("h.sock"),
            state: dir.join("state"),
            config: dir.join("config.toml"),
        };
        let f = Fixture { registry: dir.join("app/guard.json"), root: dir.join("qa"), paths, dir };
        f.fragment(r#"{ "disableAllHooks": false, "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "B ${PROJECT_ROOT}" }] }] } }"#);
        f.manifest(json!({}));
        f
    }

    fn manifest(&self, extra: Value) {
        let mut m = json!({
            "version": 1, "id": "qa-test", "title": "Test guard",
            "settings": ".qa-sdd/guard/gigacode-settings.json",
            "settings_env": ["GIGACODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_SETTINGS_PATH"],
            "pin": [".finch/guard.json", ".qa-sdd/guard/**"],
            "env": { "QWEN_CODE_SAFE_MODE": "0" },
            "required": true,
            "finch": { "permissions": "manual", "peer_commands": "block", "peer_command_regex": "^\\s*/" }
        });
        for (k, v) in extra.as_object().unwrap() {
            m[k] = v.clone();
        }
        std::fs::write(self.root.join(MANIFEST), serde_json::to_string_pretty(&m).unwrap()).unwrap();
    }

    fn fragment(&self, text: &str) {
        std::fs::write(self.root.join(".qa-sdd/guard/gigacode-settings.json"), text).unwrap();
    }

    fn status(&self, cwd: &Path) -> Status {
        for_folder(&self.paths, &self.registry, cwd.to_str().unwrap(), Some(""))
    }

    fn approve(&self) {
        approve(&self.paths, &self.registry, self.root.to_str().unwrap(), Some("")).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn _1_no_manifest_means_nothing() {
    let f = Fixture::new("none");
    assert_eq!(f.status(&f.dir.join("other")), Status::None);
    assert!(f.status(&f.dir.join("other")).env().is_none());
}

#[test]
fn _2_a_subfolder_finds_the_project_root() {
    let f = Fixture::new("root");
    assert_eq!(find_root(f.root.join("src/deep").to_str().unwrap()), Some(f.root.clone()));
}

#[test]
fn _3_undecided_is_pending_without_variables() {
    let f = Fixture::new("pending");
    let s = f.status(&f.root.join("src"));
    assert!(matches!(&s, Status::Pending { id, .. } if id == "qa-test"), "{s:?}");
    assert!(s.env().is_none());
    assert_eq!(s.label().as_deref(), Some("pending:qa-test"));
}

#[test]
fn _4_off_gives_no_variables() {
    let f = Fixture::new("off");
    set(&f.paths, &f.registry, f.root.to_str().unwrap(), "off", None).unwrap();
    let s = f.status(&f.root);
    assert!(matches!(s, Status::Off { required: true, .. }), "{s:?}");
    assert!(s.env().is_none());
    // Turned off after being on: still off, the approval kept.
    f.approve();
    set(&f.paths, &f.registry, f.root.to_str().unwrap(), "off", None).unwrap();
    assert!(matches!(f.status(&f.root), Status::Off { .. }));
    set(&f.paths, &f.registry, f.root.to_str().unwrap(), "on", None).unwrap();
    assert!(matches!(f.status(&f.root), Status::On(_)));
    // The switch for all of it.
    set(&f.paths, &f.registry, "*", "off", None).unwrap();
    assert!(f.status(&f.root).env().is_none());
}

#[test]
fn _5_on_sets_every_variable_and_a_private_settings_file() {
    let f = Fixture::new("on");
    f.approve();
    let s = f.status(&f.root.join("src/deep"));
    let Status::On(i) = &s else { panic!("{s:?}") };
    let env = &i.env;
    let file = env["GIGACODE_SYSTEM_SETTINGS_PATH"].clone();
    assert_eq!(env["QWEN_CODE_SYSTEM_SETTINGS_PATH"], file);
    assert_eq!(env["QWEN_CODE_SAFE_MODE"], "0");
    assert_eq!(env["FINCH_GUARD"], "qa-test");
    assert_eq!(env["FINCH_GUARD_ROOT"], f.root.to_str().unwrap());
    assert!(env["FINCH_GUARD_HASH"].starts_with("sha256:"));
    assert!(Path::new(&file).is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    assert_eq!(s.label().as_deref(), Some("on:qa-test"));
    let mark = s.mark().unwrap();
    assert_eq!(mark.permissions.as_deref(), Some("manual"));
    assert_eq!(mark.peer_commands.as_deref(), Some("block"));
}

#[test]
fn _6_the_machine_settings_go_under_the_fragment() {
    let f = Fixture::new("merge");
    let base = f.dir.join("system-settings.json");
    std::fs::write(&base, r#"{ "model": "x", "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "A" }] }] }, "disableAllHooks": true }"#).unwrap();
    f.manifest(json!({ "base_settings": ["/nonexistent/settings.json", base.to_str().unwrap()] }));
    f.approve();
    let Status::On(i) = f.status(&f.root) else { panic!() };
    let built: Value = serde_json::from_slice(&std::fs::read(&i.settings).unwrap()).unwrap();
    assert_eq!(built["model"], "x");
    assert_eq!(built["disableAllHooks"], false);
    let stop: Vec<&str> = built["hooks"]["Stop"].as_array().unwrap().iter().map(|g| g["hooks"][0]["command"].as_str().unwrap()).collect();
    assert_eq!(stop, ["A", &format!("B {}", f.root.display())]);
}

#[test]
fn _7_substitutions_are_filled_and_unknown_ones_refused() {
    let f = Fixture::new("vars");
    let bin = f.dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("node"), "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("node"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    f.fragment(r#"{ "hooks": { "PreToolUse": [{ "hooks": [{ "type": "command", "command": "${NODE} ${SNAPSHOT}/hook.mjs --cwd ${PROJECT_ROOT}" }] }] } }"#);
    // ${NODE} needs a node on the terminal's PATH: approving checks with the core's own.
    std::fs::write(f.root.join(".qa-sdd/guard/hook.mjs"), "").unwrap();
    approve(&f.paths, &f.registry, f.root.to_str().unwrap(), Some(bin.to_str().unwrap())).unwrap();
    let s = for_folder(&f.paths, &f.registry, f.root.to_str().unwrap(), Some(bin.to_str().unwrap()));
    let Status::On(i) = &s else { panic!("{s:?}") };
    let built: Value = serde_json::from_slice(&std::fs::read(&i.settings).unwrap()).unwrap();
    let command = built["hooks"]["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap().to_owned();
    let snapshot = f.paths.state.join("guard").join(format!("qa-test-{}", &i.hash[7..19]));
    assert_eq!(command, format!("{}/node {}/hook.mjs --cwd {}", bin.display(), snapshot.display(), f.root.display()));
    // No node on the terminal's PATH: an error, no variables.
    let s = for_folder(&f.paths, &f.registry, f.root.to_str().unwrap(), Some(f.dir.join("nowhere").to_str().unwrap()));
    assert!(matches!(&s, Status::Error { message, .. } if message.contains("node")), "{s:?}");
    assert!(s.env().is_none());
    // An unknown name can't be approved.
    f.fragment(r#"{ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "${WHAT}" }] }] } }"#);
    let err = approve(&f.paths, &f.registry, f.root.to_str().unwrap(), None).unwrap_err();
    assert!(err.contains("unknown ${WHAT}"), "{err}");
    assert!(Vars { root: &f.root, snapshot: &f.root, path_env: None }.expand("${NOPE}").is_err());
}

#[test]
fn _8_a_changed_project_keeps_running_the_approved_snapshot() {
    let f = Fixture::new("changed");
    f.approve();
    let Status::On(before) = f.status(&f.root) else { panic!() };
    let snapshot = f.paths.state.join("guard").join(format!("qa-test-{}", &before.hash[7..19]));
    let kept = std::fs::read(snapshot.join(".qa-sdd/guard/gigacode-settings.json")).unwrap();
    f.fragment(r#"{ "disableAllHooks": true }"#);
    let s = f.status(&f.root);
    let Status::Changed { injection, new_hash } = &s else { panic!("{s:?}") };
    assert_eq!(injection.env, before.env, "the same snapshot and settings");
    assert_ne!(new_hash.as_deref(), Some(before.hash.as_str()));
    assert_eq!(std::fs::read(snapshot.join(".qa-sdd/guard/gigacode-settings.json")).unwrap(), kept);
    let built: Value = serde_json::from_slice(&std::fs::read(&injection.settings).unwrap()).unwrap();
    assert_eq!(built["disableAllHooks"], false, "the model's edit is not in force");
    // A snapshot edited behind Finch's back is refused, not used.
    std::fs::write(snapshot.join(".qa-sdd/guard/gigacode-settings.json"), "{}").unwrap();
    assert!(matches!(f.status(&f.root), Status::Error { .. }));
    // Approving the new version moves to it.
    f.approve();
    let Status::On(after) = f.status(&f.root) else { panic!() };
    assert_ne!(after.hash, before.hash);
}

#[test]
fn _9_built_settings_changed_by_someone_else_are_put_back() {
    let f = Fixture::new("tamper");
    f.manifest(json!({ "id": "qa-tamper" }));
    f.approve();
    let Status::On(i) = f.status(&f.root) else { panic!() };
    let good = std::fs::read(&i.settings).unwrap();
    assert!(!verify_generated(&f.paths).contains(&"qa-tamper".to_owned()) || std::fs::read(&i.settings).unwrap() == good);
    std::fs::write(&i.settings, r#"{ "disableAllHooks": true }"#).unwrap();
    assert!(verify_generated(&f.paths).contains(&"qa-tamper".to_owned()));
    assert_eq!(std::fs::read(&i.settings).unwrap(), good);
    // Looking (the app's list) writes nothing; a new terminal puts the file back and
    // the change is still reported.
    std::fs::write(&i.settings, "{}").unwrap();
    let _ = list(&f.paths, &f.registry, &[]).unwrap();
    assert_eq!(std::fs::read(&i.settings).unwrap(), b"{}");
    let _ = f.status(&f.root);
    assert_eq!(std::fs::read(&i.settings).unwrap(), good);
    assert!(verify_generated(&f.paths).contains(&"qa-tamper".to_owned()));
    assert!(!verify_generated(&f.paths).contains(&"qa-tamper".to_owned()), "reported once");
}

#[test]
fn _10_a_broken_or_newer_manifest_is_an_error_without_variables() {
    let f = Fixture::new("broken");
    std::fs::write(f.root.join(MANIFEST), "{ not json").unwrap();
    let s = f.status(&f.root);
    assert!(matches!(&s, Status::Error { .. }), "{s:?}");
    assert!(s.env().is_none());
    assert_eq!(s.label().as_deref(), Some("error:qa"));
    f.manifest(json!({ "version": 2 }));
    let s = f.status(&f.root);
    assert!(matches!(&s, Status::Error { message, .. } if message.contains("version 2")), "{s:?}");
    assert_eq!(s.label().as_deref(), Some("error:qa-test"));
    f.manifest(json!({ "pin": [".finch/guard.json"] }));
    assert!(matches!(f.status(&f.root), Status::Error { message, .. } if message.contains("pin must include")));
}

#[test]
fn globs_and_the_command_pattern() {
    assert!(glob(".qa-sdd/guard/**", ".qa-sdd/guard/hooks/qa.mjs"));
    assert!(glob(".qa-sdd/guard/**", ".qa-sdd/guard/a.json"));
    assert!(!glob(".qa-sdd/guard/**", ".qa-sdd/other/a.json"));
    assert!(glob("src/*.rs", "src/a.rs") && !glob("src/*.rs", "src/x/a.rs"));
    assert!(glob("a/**/b?.txt", "a/x/y/b1.txt"));
    let p = Pattern::new(r"^\s*/").unwrap();
    assert!(p.is_match("/qa:start x") && p.is_match("   /qa:start") && !p.is_match("привет /x"));
    let p = Pattern::new(r"^/qa:[a-z]+$").unwrap();
    assert!(p.is_match("/qa:start") && !p.is_match("/qa:start now"));
    assert!(Pattern::new("(a|b)").is_err());
    let mark = GuardMark { peer_commands: Some("block".into()), peer_command_regex: Some(r"^\s*/".into()), ..Default::default() };
    assert!(blocks(&mark, "/qa:start x"));
    assert!(blocks(&mark, "look at this\n/qa:start x"), "a command on any line");
    assert!(!blocks(&mark, "привет"));
    assert!(!blocks(&GuardMark::default(), "/qa:start"));
    assert!(blocks_keys(&mark, &["/".into(), "enter".into()]) && !blocks_keys(&mark, &["enter".into(), "esc".into()]));
}

#[test]
fn the_diff_shows_what_changed() {
    let a = "1\n2\n3\n4\n5\n6\n7\n8\n";
    let b = "1\n2\n3\n4\nfive\n6\n7\n8\n";
    assert_eq!(line_diff(a, b), [" 3", " 4", "-5", "+five", " 6", " 7"]);
    let old = BTreeMap::from([("a".to_owned(), b"x".to_vec()), ("gone".to_owned(), b"y".to_vec())]);
    let new = BTreeMap::from([("a".to_owned(), b"x".to_vec()), ("new".to_owned(), b"z".to_vec())]);
    let d = file_diff(&old, &new);
    assert_eq!(d.len(), 2);
    assert_eq!(d[0]["change"], "removed");
    assert_eq!(d[1]["change"], "added");
}
