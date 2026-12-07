// Finch: getting a new worktree ready (Settings › Mods › Worktree setup). A worktree is a
// second checkout of the same repository on another branch: git puts in it only what is
// committed. What git ignores (.env, local configs, test data, .gigacode/) stays in the
// main checkout, so an agent there misses it. These helpers pick what to copy over and the
// command to run first (installing dependencies). Tested by scripts/worktree-prep.test.ts.

/** Rebuilt by the setup command or too big to copy: never offered. */
const HEAVY = new Set([
  "node_modules", ".venv", "venv", "env", "target", "dist", "build", "out", ".gradle", ".next", ".nuxt",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".cache", "coverage", ".nyc_output",
  ".turbo", ".parcel-cache", "logs", "tmp", ".DS_Store", ".finch-worktrees", ".terraform",
]);

/** Offered ticked: settings and secrets an agent or a test run needs. */
export function usual(path) {
  const name = String(path).replace(/\/$/, "").split("/").pop();
  return /^\.env(\..+)?$/.test(name) || /^\.(gigacode|qwen)$/.test(name) || /(^|[._-])local([._-]|$)/i.test(name) || /^application-local/i.test(name);
}

/**
 * What can be copied, from `git ls-files --others --ignored --exclude-standard --directory`
 * run in the main checkout: [{ path, dir, on }], top-level-ish entries, heavy ones left out.
 * `chosen`: paths picked before (the project's .finch/worktree.json, or remembered); when
 * given, those are ticked instead of the usual ones.
 */
export function candidates(listing, chosen) {
  const out = [];
  const seen = new Set();
  for (const raw of String(listing ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.replace(/\/$/, "").split("/");
    if (parts.some((p) => HEAVY.has(p))) continue;
    // Deep files (src/x/y.local.json) only when they look like settings; else their top folder.
    const path = parts.length > 2 && !usual(line) ? `${parts[0]}/` : line;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push({ path, dir: path.endsWith("/"), on: chosen ? chosen.some((c) => same(c, path)) : usual(path) });
  }
  // What the project names but git didn't list (a file that's tracked elsewhere): still offered.
  for (const c of chosen ?? []) if (!out.some((x) => same(x.path, c))) out.push({ path: c, dir: c.endsWith("/"), on: true });
  return out.sort((a, b) => Number(b.on) - Number(a.on) || a.path.localeCompare(b.path)).slice(0, 40);
}

const same = (a, b) => String(a).replace(/\/$/, "") === String(b).replace(/\/$/, "");

/** The project's .finch/worktree.json: { copy: [paths], setup: "command" }, or null. */
export function readConfig(text) {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    const copy = Array.isArray(v?.copy) ? v.copy.filter((p) => typeof p === "string" && safe(p)) : undefined;
    const setup = typeof v?.setup === "string" ? v.setup : undefined;
    return { copy, setup };
  } catch { return null; }
}

/** A path inside the checkout: relative, no "..". */
export function safe(path) {
  const p = String(path);
  return p.length > 0 && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes("..");
}

/** `cp` arguments that copy `path` from `from` into `to` (folders whole, keeping times). */
export function copyArgs(from, to, path) {
  const p = String(path).replace(/\/$/, "");
  return ["-Rp", `${from}/${p}`, `${to}/${p}`];
}

/** The folder `cp` needs to exist first, or null at the top. */
export function parentOf(to, path) {
  const p = String(path).replace(/\/$/, "");
  const at = p.lastIndexOf("/");
  return at < 0 ? null : `${to}/${p.slice(0, at)}`;
}

/**
 * The first tab's command with the setup in front: the setup's output stays on screen, and
 * the program (GigaCode, or the shell) starts after it either way.
 */
export function withSetup(argv, setup) {
  const cmd = String(setup ?? "").trim();
  if (!cmd) return argv;
  if (Array.isArray(argv) && argv.length) return ["sh", "-c", `${cmd}; exec "$@"`, "sh", ...argv];
  return ["sh", "-c", `${cmd}; exec "\${SHELL:-sh}"`];
}
