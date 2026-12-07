// Finch: where a file link clicked in a terminal opens (Settings › Mods › File links).
// Pure helpers: the link handler (link.js) and the settings page use them; tests run them.
//
// Modes: "system" — the system's app for that kind of file (what Finch always did);
// "finch" — a file tab in Finch, in the clicked terminal's space; "app" — one app the
// person picked (GigaIDE, IntelliJ IDEA, VS Code, …), at the line the link names.

export const MODE = "finch.links.files";
export const APP = "finch.links.app";
export const MODES = ["system", "finch", "app"];

/** The mode from shared state: anything unknown is "system". */
export function modeOf(value) {
  return MODES.includes(value) ? value : "system";
}

// Files a text editor tab can't show: these keep going to the system.
const BINARY = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "tif", "tiff", "heic", "svgz",
  "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "jar", "war", "dmg", "pkg", "deb", "rpm", "iso",
  "mp3", "mp4", "mov", "avi", "mkv", "wav", "flac", "ogg", "webm", "m4a",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "key", "numbers", "pages",
  "exe", "dll", "so", "dylib", "o", "a", "class", "pyc", "wasm", "bin", "sqlite", "db",
  "ttf", "otf", "woff", "woff2", "app",
]);

/** Whether a Finch file tab can show this path (by its extension; none counts as text). */
export function textual(path) {
  const name = String(path ?? "").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return true;
  return !BINARY.has(name.slice(dot + 1).toLowerCase());
}

const JETBRAINS = /giga|idea|intellij|webstorm|pycharm|phpstorm|rubymine|goland|clion|rider|datagrip|android studio|fleet/i;
const VSCODE = /(^|[\/\s-])(code|codium|cursor|windsurf)([\s.-]|$)|visual studio code/i;

/** What kind of app a path names, by its name: "jetbrains", "vscode" or "other". */
export function appKind(app) {
  const name = String(app ?? "").replace(/\/+$/, "").split("/").pop() ?? "";
  if (JETBRAINS.test(name)) return "jetbrains";
  if (VSCODE.test(name)) return "vscode";
  // A launcher inside an app folder (/opt/gigaide/bin/idea.sh): the folder says what it is.
  if (JETBRAINS.test(app)) return "jetbrains";
  if (VSCODE.test(app)) return "vscode";
  return "other";
}

/**
 * The program and arguments that open `file` in `app` (at `line`/`column` where the app
 * takes them). A macOS bundle (…/X.app) goes through `open`; anything else is run itself.
 */
export function launch(app, file, line, column, platform) {
  const kind = appKind(app);
  const at = Number.isInteger(line) && line > 0 ? line : null;
  const col = at && Number.isInteger(column) && column > 0 ? column : null;
  const bundle = platform === "macos" && /\.app\/?$/i.test(String(app));
  if (kind === "jetbrains") {
    const args = [...(at ? ["--line", String(at)] : []), ...(col ? ["--column", String(col)] : []), file];
    // -n: a second launch hands the file to the running IDE (as its own launcher does).
    return bundle ? { cmd: "open", args: ["-na", app, "--args", ...args] } : { cmd: app, args };
  }
  if (kind === "vscode") {
    const target = at ? `${file}:${at}${col ? `:${col}` : ""}` : file;
    if (bundle) return { cmd: "open", args: ["-a", app, file] };
    return { cmd: app, args: at ? ["-g", target] : [file] };
  }
  return bundle ? { cmd: "open", args: ["-a", app, file] } : { cmd: app, args: [file] };
}

/** A shell line that starts the app detached, so it outlives Finch's exec. */
export const DETACH = 'nohup "$0" "$@" >/dev/null 2>&1 </dev/null &';

/**
 * What to do with a clicked file link: "pass" (the system opens it), { tab: {...} } for a
 * Finch file tab, or { run: { cmd, args } } for the picked app.
 */
export function decide({ mode, app, link, source, platform, isDir }) {
  const path = link?.path;
  if (link?.kind !== "file" || !path || isDir) return "pass";
  if (mode === "finch") {
    if (!textual(path)) return "pass";
    const tab = { mod: "file-tab", props: { file: path }, name: path.split("/").pop() };
    if (source?.space) tab.space = source.space;
    return { tab };
  }
  if (mode === "app" && app) return { run: launch(app, path, link.line, link.column, platform) };
  return "pass";
}
