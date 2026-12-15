"""Exercise a packaged Finch Closed window in a disposable home on macOS or Linux.

    python3 scripts/test-session-recovery.py path/to/archive.tar.gz [screenshot.png]
"""
import getpass
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time


def test_window(home, archive):
    mac = sys.platform == "darwin"
    sp.run(["tar", "-xzf", archive, "-C", home], check=True)
    app = home / ("Finch Closed.app/Contents/MacOS/Finch" if mac else "finch-closed/finch")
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
printf '{"pid":%s,"sessionId":"proof-%s"}' "$$" "$id" > "$HOME/.gigacode/sessions/$$.json"
printf '\033]0;GigaCode - demo\007'
printf 'Finch recovery test  |  terminal %s\nArguments: %s\n' "$id" "$*"
printf '%s\n' "$PWD" "$*" >> "$HOME/$id.log"
while read line; do printf 'Received %s: %s\n' "$id" "$line"; done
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
        for cmd, name in [("space.new", "Recovery"), ("tab.new", "Session B")]:
            args = dict(name=name, folder=str(project), argv=["gigacode", "-m", "test"], task="first")
            tabs.append(query(app, "do", cmd, json.dumps(args))["terminal"])
        wait("both session IDs on disk", saved)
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
            log = home / (t + ".log")
            wait("relaunch " + t, lambda: len(log.read_text().splitlines()) >= 4)
            rows = log.read_text().splitlines()
            assert rows == [str(project), "-m test -i first", str(project), "-m test --resume proof-" + t], rows
            query(hc, "--json", "send", t, "Продолжить")
            wait("reply " + t, lambda: f"Received {t}: Продолжить" in run(hc, "read", t).stdout)
            print("Resumed and received input", t, rows[-1])
        if len(sys.argv) > 2:
            run(app, "shot", Path(sys.argv[2]).resolve())
        close()
    finally:
        if window and window.poll() is None:
            window.terminate()
            window.wait(timeout=15)
        run(hc, "server", "stop", check=False)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir="/var/tmp", prefix="fwin-") as tmp:
        test_window(Path(tmp).resolve(), sys.argv[1])
