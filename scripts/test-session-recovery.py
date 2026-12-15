"""Exercise a packaged Finch Closed window in a disposable home on macOS or Linux.

    python3 scripts/test-session-recovery.py path/to/archive.tar.gz [screenshot.png]
"""
import getpass
import json
import os
import re
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time


def test_window(home, archive):
    mac = sys.platform == "darwin"
    sp.run(["tar", "-xzf", archive, "-C", home], check=True)
    app = home / ("Finch Closed.app/Contents/MacOS/Finch" if mac else "finch-closed/finch")
    if not mac:
        version = (app.parent / "VERSION").read_text().strip()
        assert app.with_name(f"finch-{version}").samefile(app)
        assert archive.endswith(f"-{version}.tar.gz")
        assert version in sp.check_output([app, "--version"], text=True)
    hc = app.with_name("hc")
    project = home / "project"
    config = home / "config/finch"
    registry = home / "state/finch-core/smoke/terminals.json"
    for path in [config, project, home / "bin", home / "run", home / ".gigacode/sessions"]:
        path.mkdir(parents=True, mode=0o700)
    env = dict(HOME=str(home), USER=getpass.getuser(), PATH="/usr/bin:/bin:/usr/sbin:/sbin",
               SHELL="/bin/zsh" if mac else "/bin/bash", ZDOTDIR=str(home), HC_SESSION="smoke",
               FINCH_APP_HOME=str(config), FINCH_APP_NO_SOUND="1", LANG="en_US.UTF-8" if mac else "C.UTF-8",
               XDG_CONFIG_HOME=str(home / "config"), XDG_STATE_HOME=str(home / "state"),
               XDG_RUNTIME_DIR=str(home / "run"))
    env.update({k: os.environ[k] for k in ("DISPLAY", "XAUTHORITY") if k in os.environ})
    (config / "settings.json").write_text('{"language":"ru"}')
    (config / "shared.json").write_text('{"frame.welcomed":"test"}')
    (home / (".zshrc" if mac else ".bashrc")).write_text('export PATH="$HOME/bin:$PATH"\n')
    # Only visible in an interactive shell. Its child writes the agent's PID file.
    launcher = home / "bin/gigacode"
    launcher.write_text("""#!/bin/sh
if [ "$1" = --help ]; then echo --resume; exit; fi
sh "$HOME/cli" "$@"
exit $?
""")
    launcher.chmod(0o700)
    (home / "cli").write_text(r"""id=$HC_TERMINAL_ID
sid=proof-$id
case "$*" in *--resume*) for last in "$@"; do :; done; sid=$last;; esac
printf '{"pid":%s,"sessionId":"%s"}' "$$" "$sid" > "$HOME/.gigacode/sessions/$$.json"
printf '\033]0;GigaCode - demo\007'
printf 'Finch recovery test  |  terminal %s\nArguments: %s\n' "$id" "$*"
printf '%s\n' "$PWD" "$*" >> "$HOME/$id.log"
while read line; do if [ "$line" = exit-now ]; then exit; fi; printf 'Received %s: %s\n' "$id" "$line"; done
""")

    def run(*args, check=True):
        r = sp.run(args, cwd=home, env=env, capture_output=True, text=True, timeout=45)
        if check and r.returncode:
            raise RuntimeError((args, r.stdout, r.stderr))
        return r

    def query(*args):
        return json.loads(run(*args).stdout)

    def wait(label, ready):
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline:
            if window.poll() is not None:
                raise RuntimeError(f"Window exited with {window.returncode} during {label}")
            if ready():
                return
            time.sleep(0.25)
        raise TimeoutError(label)

    def start():
        nonlocal window
        window = sp.Popen([app], env=env, cwd=home, stdin=sp.DEVNULL)
        wait("startup", lambda: run(app, "status", check=False).returncode == 0)

    def close():
        run(app, "do", "app.quit" if mac else "window.close", check=False)
        assert window.wait(timeout=20) == 0

    def visible():
        return [term["terminal"] for space in query(app, "ls")["spaces"] if space["folder"] == str(project)
                for tab in space["tabs"] for term in tab["terminals"]]

    def saved():
        terms = json.loads(registry.read_text())["terminals"]
        return all(terms.get(t[1:], {}).get("agent_session") == "proof-" + t for t in tabs)

    def pids():
        return [query(hc, "--json", "get", t)["foreground"]["pid"] for t in tabs]

    window = None
    tabs = []
    try:
        start()
        log = registry.with_name("session-recovery.log")

        def diagnostics(**kwargs):
            return query(app, "do", "session.diagnostics", json.dumps(kwargs))

        assert not diagnostics()["enabled"] and not log.exists()
        assert diagnostics(enabled=True)["enabled"] and log.is_file()
        assert log.stat().st_mode & 0o777 == 0o600
        run(app, "check", config / "frame/settings")
        run(app, "do", "app.settings", json.dumps({"section":"diagnostics"}))
        time.sleep(0.6)
        assert not query(app, "status")["errors"]
        if len(sys.argv) > 2:
            run(app, "shot", Path(sys.argv[2]).resolve().with_name("session.diagnostics.png"))
        run(app, "do", "overlay.close")
        for cmd, name in [("space.new", "Recovery"), ("tab.new", "Session B")]:
            args = dict(name=name, folder=str(project), argv=["gigacode", "-m", "test"], task="first")
            tabs.append(query(app, "do", cmd, json.dumps(args))["terminal"])
        wait("both session IDs on disk", saved)
        def checkpoint():
            snapshot = config / "recovery.json"
            return snapshot.exists() and {s["id"] for s in json.loads(snapshot.read_text())["sessions"]} == {"proof-"+t for t in tabs}
        wait("window checkpoint", checkpoint)
        before = pids()
        close()
        start()
        wait("same tabs after window restart", lambda: visible() == tabs)
        assert pids() == before and len(set(before)) == 2
        print("Window restart kept both running agents", before)
        close()

        # Lose the entire terminal backend and restart from the desktop.
        run(hc, "server", "stop")
        env.pop("SHELL")
        start()
        wait("same tabs after core loss", lambda: visible() == tabs)
        for t in tabs:
            launch_log = home / (t + ".log")
            wait("relaunch " + t, lambda: len(launch_log.read_text().splitlines()) >= 4)
            rows = launch_log.read_text().splitlines()
            assert rows == [str(project), "-m test -i first", str(project), "-m test --resume proof-" + t], rows
            query(hc, "--json", "send", t, "Продолжить")
            wait("reply " + t, lambda: f"Received {t}: Продолжить" in run(hc, "read", t).stdout)
            print("Resumed and received input", t, rows[-1])
        if len(sys.argv) > 2:
            run(app, "shot", Path(sys.argv[2]).resolve())
        wait("confirmed IDs in window", checkpoint)
        if not mac:
            # Xvfb's own clipboard. Do not touch a developer's system clipboard.
            if os.environ.get("FINCH_TEST_XVFB"):
                image = app.parent / "finch.png"
                sp.run(["xclip", "-selection", "clipboard", "-t", "image/png", "-i", image], check=True, env=env)
                wait("clipboard owner", lambda: sp.run(
                    ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"],
                    capture_output=True, env=env, timeout=5).stdout == image.read_bytes())
                wait("foreground session", lambda: any(s["active"] == tabs[1] for s in
                     query(app, "do", "session.status")["sessions"]))
                run(app, "do", "terminal.paste")
                wait("image on disk", lambda: len(list(project.glob("tmp/finch-shots/*.png"))) == 1)
                shot = next(project.glob("tmp/finch-shots/*.png"))
                assert shot.read_bytes() == image.read_bytes()
                wait("relative image reference", lambda: "@" + str(shot.relative_to(project)) in run(hc, "read", tabs[1]).stdout)
                print("Verified local image paste in project", shot.name)
        close()
        # The desktop killed only the agent. The core and its shell remain alive.
        query(hc, "--json", "send", tabs[0], "exit-now")
        for _ in range(50):
            term = query(hc, "--json", "get", tabs[0])
            if (term.get("foreground") or {}).get("pid") == term["pid"]:
                break
            time.sleep(0.2)
        else:
            raise AssertionError("Agent never returned to shell")
        start()
        def status():
            return query(app, "do", "session.status")["sessions"]
        wait("both conversations after agent-only loss",
             lambda: len(status()) == 2 and all(s["state"] == "restored" for s in status()))
        rows = status()
        recovered = next(s["active"] for s in rows if s["id"] == "proof-" + tabs[0])
        assert recovered != tabs[0] and len(visible()) == 3, rows
        query(hc, "--json", "send", recovered, "Продолжить")
        wait("recovered agent answers", lambda: f"Received {recovered}: Продолжить" in run(hc, "read", recovered).stdout)
        print("Resumed the missing agent while the shell stayed alive", recovered)
        logs = home / ".gigacode/projects" / re.sub("[^a-zA-Z0-9]", "-", str(project)) / "chats"
        logs.mkdir(parents=True, exist_ok=True)
        data = [json.dumps(dict(type=who, cwd=str(project), message={"parts":[{"text":message}]}))
                for who, message in [("user", "Review the code"), ("assistant", "Ошибка E0425 in src/main.rs")]]
        (logs / "earlier-chat.jsonl").write_text("\n".join(data) + "\n")
        for cmd in ["session.recovery", "session.history"]:
            args = [json.dumps({"query":"ошибка"})] if cmd.endswith("history") else []
            run(app, "do", cmd, *args)
            time.sleep(1)
            ui = query(app, "status")
            assert not ui["errors"] and "session-center" in ui["overlays"], ui
            if len(sys.argv)>2:
                run(app, "shot", Path(sys.argv[2]).resolve().with_name(cmd + ".png"))
            run(app, "do", "overlay.close")
        args = json.dumps({"folder":str(project), "id":"proof-"+tabs[0]})
        assert query(app, "do", "session.resume", args)["terminal"] == recovered
        assert len(visible()) == 3
        print("Session center, search and focus without duplication passed")
        original = next(s for s in rows if s["terminal"] == tabs[1])
        query(app, "do", "tab.close", json.dumps({"id": original["tab"], "confirmed": True}))
        wait("removed tab", lambda: tabs[1] not in visible())
        wait("old terminal gone", lambda: all(s["active"] != tabs[1] for s in status()))
        result = query(app, "do", "session.restore")
        assert result.get("restored", 0) > 0, result
        wait("restored closed tab", lambda: len(visible()) == 3 and all(s["state"] == "restored" for s in status()))
        assert recovered in visible()
        print("Layout restored a missing conversation and kept the new tab")
        assert diagnostics()["enabled"]
        assert not diagnostics(enabled=False)["enabled"]
        before = log.read_bytes()
        if len(sys.argv) > 2:
            Path(sys.argv[2]).resolve().with_name("session-example.log").write_bytes(before)
        for marker in (str(home), "proof-", "Продолжить", "first", "-m test", "E0425"):
            assert marker.encode() not in before, marker
        events = [json.loads(line) for line in before.splitlines()]
        assert {e["source"] for e in events} == {"core", "window"}
        names = {e["event"] for e in events}
        for name in ["window.start", "window.closing", "core.start", "core.stop", "terminal.foreground",
                     "agent.confirmed", "snapshot.saved", "recovery.launch", "recovery.retry", "logging.disabled"]:
            assert name in names, (name, names)
        assert any(e["data"].get("reason") == "retry_shell" for e in events)
        assert any(e["data"].get("action") == "resume_id" for e in events)
        print("Diagnostics verified", len(events), "private events", sorted(names))
        close()
        start()
        assert not diagnostics()["enabled"]
        close()
        run(hc, "server", "stop")
        assert log.read_bytes() == before
        print("No further writes after disabling diagnostics")
    finally:
        if window and window.poll() is None:
            window.terminate()
            window.wait(timeout=15)
        run(hc, "server", "stop", check=False)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir="/var/tmp", prefix="fwin-") as tmp:
        test_window(Path(tmp).resolve(), sys.argv[1])
