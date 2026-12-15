// Finch: an agent's conversation as a formatted chat, beside its terminal.
//
// The agent keeps running in its terminal (in finch-core, so it survives the
// window); this pane reads the agent's own session log and shows it as
// messages: Markdown answers, folded reasoning, tool calls with their results.
// What you type here goes to the terminal with `hc send`.
//
// Long sessions: only the end of the log is read (FIRST bytes), new lines are
// followed from a byte offset, and at most KEEP blocks stay in memory while
// following; "Show earlier" pages back from disk. A 40-hour log costs what is
// on screen, not what is on disk.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Scrollbar, TextView, TextareaState, Textarea } from "gpui-base";
import { theme, props, terminals, agents, hc, run, exec, home, readTextFile, pickFiles, gigacodeLogById, keepScreenshot, fileTail, fileBefore, recentFiles, checking, settings, window, tr, shared, setShared, notify } from "finch";
import { decodeLines, decodeJson, fold, summary, clip } from "./decode.js";

const KEEP = 300; // blocks held while following the end
const BROWSE = 1500; // the most held while reading back
const FIRST = 768 * 1024; // bytes read when the chat opens
const PAGE = 512 * 1024; // bytes read per "Show earlier"
const FOLLOW = 2 * 1024 * 1024; // the most read per follow tick
const W = (name) => `mods/workspace-chrome/${name}.svg`;

const CLAIMS = "finch.chat.claims"; // log path → the terminal whose chat shows it
const MANUAL = "finch.chat.manual"; // terminal → a log the person picked
const FORCED = "finch.chat.kind"; // terminal → the agent the person said it runs

// Which log family a terminal's agent writes, by program, report or command.
// GigaCode clones (gigacode-qa, ...) share GigaCode's folder and format.
function kindOf(term) {
  const exe = (term?.argv?.[0] ?? "").split("/").pop();
  for (const k of [term?.program?.key, term?.report?.app, exe, term?.foreground?.name]) {
    if (!k) continue;
    if (k === "claude" || k === "claude-code") return "claude";
    if (k.startsWith("gigacode") || k === "gcli") return "gigacode";
    if (k === "qwen" || k === "qwen-code") return "qwen";
  }
  for (const a of term?.foreground?.argv ?? []) {
    const base = a.split("/").pop();
    if (base.startsWith("gigacode")) return "gigacode";
    if (base === "qwen" || a.includes("/qwen-code/")) return "qwen";
    if (base === "claude") return "claude";
  }
  return null;
}

// Session logs only: Qwen Code keeps <id>.runtime.json and <id>.title.json beside
// <id>.jsonl; older forks write session-<time>.json (or <id>.json) per session.
// A side file (<id>.usage.json, anything with a second dot) is never the log.
function isLog(path) {
  const parts = path.split("/");
  const name = parts.pop();
  if (parts.includes("sessions")) return false;
  if (name.endsWith(".jsonl")) return name.split(".").length === 2;
  return name.endsWith(".json") && name.split(".").length === 2 && !/^(logs|meta|settings|installation_id|gigacode_token|oauth_creds|google_accounts)\.json$/.test(name);
}

// The session id a log is named for (<id>.jsonl, session-<time>-<id>.json).
const idOf = (path) => path.split("/").pop().replace(/\.jsonl?$/, "");

// A value given after `flag` in the agent's command (`--session-id x`, `-m x`).
function argAfter(argv, ...flags) {
  for (let i = 0; i < (argv?.length ?? 0) - 1; i++) if (flags.includes(argv[i])) return argv[i + 1];
  for (const a of argv ?? []) for (const f of flags) if (a.startsWith(`${f}=`)) return a.slice(f.length + 1);
  return null;
}

const sanitize = (p) => p.replace(/[^A-Za-z0-9]/g, "-");

export default class Chat extends View {
  init(_props, cx) {
    this.address = props()?.terminal ?? null;
    this.born = Date.now();
    this.seen = false;
    this.kind = null;
    this.path = null;
    this.format = "jsonl";
    this.blocks = [];
    this.first = 0;
    this.end = 0;
    this.size = 0;
    this.model = null;
    this.dirs = null;
    this.open = new Set();
    this.atEnd = true;
    this.note = null;
    this.scroll = ScrollHandle.new();
    this.input = TextareaState.new({ placeholder: tr("Message the agent… (⌘↵ or Ctrl+↵ sends)"), rows: 3 });
    this.input.on("paste_other", (_e, cx) => cx.spawn(async (cx) => {
      const term = this.term();
      const folder = term?.foreground?.cwd || term?.cwd;
      if (!folder || this.address.includes("/")) {
        notify({ title: "Select a running local agent.", level: "warning" }); return;
      }
      const shot = keepScreenshot(folder);
      if (!shot) return;
      if (shot.error) { notify({ title: "Image not pasted", body: shot.error, level: "warning" }); return; }
      const prefix = ["gigacode", "qwen"].includes(kindOf(term)) || term.foreground?.session_id ? "@" : "";
      this.input.replace(prefix + shot.rel + " ");
      cx.notify();
    }));
    this.input.on("submit", (_e, cx) => this.send(cx));
    if (checking()) return;
    cx.spawn(async (cx) => {
      // A chat opened with its agent waits (up to 15 s) for the terminal to be listed.
      for (let i = 0; i < 30 && this.address && !this.term(); i++) await cx.sleep(500);
      await this.attach();
      this.toEnd();
      cx.notify();
    });
    cx.timer.every(1200, (cx) => {
      if (window()?.visible === false) return;
      if (this.follow(cx)) cx.notify();
    });
    cx.timer.every(2000, (cx) => {
      if (window()?.visible === false) return;
      cx.spawn(async (cx) => { if (await this.relocate()) cx.notify(); });
    });
  }

  term() {
    return terminals().find((t) => t.address === this.address) ?? null;
  }

  // The folders this agent's logs can be in, for this terminal's folder and its repository.
  async places(term) {
    const cwd = term.foreground?.cwd || term.cwd;
    const roots = [cwd];
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
    if (top?.code === 0 && top.stdout.trim()) roots.unshift(top.stdout.trim());
    if (this.kind === "claude") return { roots, dirs: roots.map((r) => ({ dir: `~/.claude/projects/${sanitize(r)}`, depth: 0 })) };
    const bases = this.bases();
    const dirs = [];
    for (const base of bases) {
      for (const r of roots) {
        dirs.push({ dir: `${base}/projects/${sanitize(r)}/chats`, depth: 0 });
        const h = await exec("sh", ["-c", 'printf %s "$1" | (shasum -a 256 2>/dev/null || sha256sum) | cut -d" " -f1', "sh", r]).catch(() => null);
        const hash = h?.stdout.trim();
        if (hash) dirs.push({ dir: `${base}/tmp/${hash}/chats`, depth: 0 });
      }
      // Any other layout of the same agent: chat logs anywhere under its folder,
      // still only ones written since this agent started (see pick).
      dirs.push({ dir: base, depth: 4, deep: true });
    }
    return { roots, dirs, base: bases[0] };
  }

  // Where this agent keeps its files: GigaCode in ~/.gigacode (a fork that kept
  // Qwen's folder: ~/.qwen), Qwen Code in ~/.qwen.
  bases() {
    if (this.kind === "qwen") return ["~/.qwen"];
    return [...new Set(["~/.gigacode", ...(this.found ?? []), "~/.qwen"])];
  }

  // Other GigaCode folders in the home folder (~/.gigacode-qa, ~/.gigacode-cli).
  async discover() {
    if (this.kind !== "gigacode" || this.found) return;
    const r = await exec("sh", ["-c", 'cd "$HOME" && for d in .giga* .gc*; do [ -d "$d" ] && echo "$d"; done', "sh"]).catch(() => null);
    this.found = (r?.stdout ?? "").split("\n").map((d) => d.trim()).filter(Boolean).map((d) => `~/${d}`);
  }

  // The session the agent in this terminal runs, from the file Qwen Code (and
  // GigaCode built on it) keeps per process: <base>/sessions/<pid>.json. The
  // process is the terminal's foreground program or its child (a relaunch).
  async sessionOf(term) {
    if (term.foreground?.session_id) {
      this.sid = term.foreground.session_id;
      return this.sid;
    }
    const fg = term.foreground?.pid;
    if (!fg || this.kind === "claude") return null;
    // Read every time: /clear starts a new session in the same process.
    this.ppids ??= new Map();
    for (const base of this.bases()) {
      for (const f of recentFiles(`${base}/sessions`, ".json", 0, 40)) {
        let d;
        try { d = JSON.parse((await readTextFile(f.path)) ?? "{}"); } catch { continue; }
        if (!d?.sessionId || !d.pid) continue;
        if (d.pid !== fg && !this.ppids.has(d.pid)) {
          const r = await exec("ps", ["-o", "ppid=", "-p", String(d.pid)]).catch(() => null);
          this.ppids.set(d.pid, r?.code === 0 ? Number(r.stdout.trim()) : 0);
        }
        if (d.pid === fg || this.ppids.get(d.pid) === fg) {
          this.sid = d.sessionId;
          return d.sessionId;
        }
      }
    }
    this.sid = null;
    return null;
  }

  candidates() {
    const out = [];
    const seen = new Set();
    for (const { dir, depth, deep } of this.dirs?.dirs ?? []) {
      for (const suffix of [".jsonl", ".json"]) {
        for (const f of recentFiles(dir, suffix, depth, 20)) {
          // Deep finds count only inside a chats folder (not settings, tokens, caches).
          if (seen.has(f.path) || (deep && !f.path.includes("/chats/"))) continue;
          seen.add(f.path);
          out.push({ ...f, deep: Boolean(deep) });
        }
      }
    }
    return out.filter((f) => isLog(f.path)).sort((a, b) => b.modified - a.modified);
  }

  // Which log is this terminal's session: the one it was started with (--session-id),
  // the one the person picked, else the newest that no other chat shows.
  pick(term) {
    const manual = (shared(MANUAL) ?? {})[this.address];
    if (manual) return manual;
    const files = this.candidates();
    const id = this.sid ?? argAfter(term.argv, "--session-id", "--resume") ?? argAfter(term.foreground?.argv, "--session-id", "--resume");
    if (id) {
      const own = files.find((f) => idOf(f.path) === id) ?? files.find((f) => f.path.includes(id));
      // A known session: its log or nothing yet (it appears with the first message).
      if (own || this.sid) return own?.path ?? gigacodeLogById(id) ?? null;
    }
    const claims = shared(CLAIMS) ?? {};
    const live = new Set(terminals().map((t) => t.address));
    const free = files.filter((f) => !claims[f.path] || claims[f.path] === this.address || !live.has(claims[f.path]));
    // Another session's older log is never shown: only one written since this agent started.
    const since = (this.startedMs(term) ?? 0) - 5000;
    const recent = free.filter((f) => f.modified >= since);
    // This project's folders first; elsewhere in the agent's folder only when they have nothing.
    return (recent.find((f) => !f.deep) ?? recent.find((f) => f.deep))?.path ?? null;
  }

  // When the agent in this terminal started (the foreground program's start, else the terminal's).
  startedMs(term) {
    if (term.foreground?.pid !== this.fgPid) {
      this.fgPid = term.foreground?.pid;
      this.fgSeen = Date.now();
    }
    return Math.max(term.created_ms ?? 0, this.fgPid ? this.fgSeen - 2000 : 0);
  }

  claim(path) {
    const claims = { ...(shared(CLAIMS) ?? {}) };
    for (const [p, t] of Object.entries(claims)) if (t === this.address && p !== path) delete claims[p];
    claims[path] = this.address;
    setShared(CLAIMS, claims);
  }

  async attach() {
    const term = this.term();
    if (!term) {
      // A chat opened with its agent can start before the terminal is listed:
      // the session has ended only once its terminal was seen, or after 15 s.
      const young = Date.now() - this.born < 15000;
      this.note = !this.address ? "no-terminal" : this.seen || !young ? "ended" : null;
      return;
    }
    this.seen = true;
    if (this.note === "ended" || this.note === "no-terminal") this.note = null;
    this.kind = (shared(FORCED) ?? {})[this.address] ?? kindOf(term);
    if (!this.kind) {
      this.note = "unsupported";
      return;
    }
    await this.discover();
    this.dirs = await this.places(term);
    this.model = argAfter(term.argv, "-m", "--model") ?? argAfter(term.foreground?.argv, "-m", "--model") ?? (await this.defaultModel());
    await this.sessionOf(term);
    const path = this.pick(term);
    if (!path) {
      this.note = "waiting";
      return;
    }
    await this.load(path);
  }

  async defaultModel() {
    if (this.kind === "claude") return null;
    const base = this.bases()[0];
    try {
      const d = JSON.parse((await readTextFile(`${home()}${base.slice(1)}/settings.json`)) ?? "{}");
      return typeof d.model === "string" ? d.model : d.model?.name ?? null;
    } catch {
      return null;
    }
  }

  take(blocks) {
    const shown = [];
    for (const b of blocks) {
      if (b.kind === "meta") { if (b.model) this.model = b.model; }
      else shown.push(b);
    }
    return shown;
  }

  async load(path) {
    this.path = path;
    this.format = path.endsWith(".json") ? "json" : "jsonl";
    this.claim(path);
    try {
      if (this.format === "json") {
        const text = (await readTextFile(path)) ?? "";
        this.size = text.length;
        this.blocks = fold([], this.take(decodeJson(text)));
        if (this.blocks.length > KEEP) this.blocks.splice(0, this.blocks.length - KEEP);
        this.first = 0;
      } else {
        const r = fileTail(path, null, FIRST);
        this.blocks = fold([], this.take(decodeLines(this.kind, r.lines, r.start)));
        this.first = r.start;
        this.end = r.end;
      }
      this.note = null;
    } catch (e) {
      this.note = "unreadable";
      this.error = String(e?.message ?? e);
    }
  }

  // New lines since the last look. True when something changed.
  follow(cx) {
    if (!this.path) return false;
    let r;
    try {
      r = fileTail(this.path, this.format === "json" ? null : this.end, this.format === "json" ? 1 : FOLLOW);
    } catch {
      return false;
    }
    if (this.format === "json") {
      // A JSON session is rewritten whole: read it again when it changes.
      if (r.size === this.size) return false;
      this.size = r.size;
      cx.spawn(async (cx) => {
        const wasAtEnd = this.isAtEnd();
        await this.load(this.path);
        if (wasAtEnd) this.toEnd();
        cx.notify();
      });
      return false;
    }
    if (r.size < this.end) {
      cx.spawn(async (cx) => { await this.load(this.path); this.toEnd(); cx.notify(); });
      return false;
    }
    if (!r.lines.length) {
      this.end = r.end;
      return false;
    }
    const wasAtEnd = this.isAtEnd();
    fold(this.blocks, this.take(decodeLines(this.kind, r.lines, r.start)));
    this.end = r.end;
    if (wasAtEnd) {
      if (this.blocks.length > KEEP) {
        this.blocks.splice(0, this.blocks.length - KEEP);
        this.first = this.blocks[0].off;
      }
      this.toEnd();
    }
    return true;
  }

  // A newer log of this terminal's own means a new session (/clear, a restart).
  // A log another chat shows, or one appearing while ours still grows, is not ours.
  async relocate() {
    if (!this.kind || !this.path) {
      await this.attach();
      return Boolean(this.path);
    }
    const term = this.term();
    if (!term) return false;
    const manual = (shared(MANUAL) ?? {})[this.address];
    if (manual) {
      // A resumed session stays until the agent is in yet another one (/clear, a restart).
      await this.sessionOf(term);
      if (!this.resumed || !this.sid || this.sid === this.resumed.from || this.sid === idOf(manual)) return false;
      this.resumed = null;
      const left = { ...(shared(MANUAL) ?? {}) };
      delete left[this.address];
      setShared(MANUAL, left);
    }
    await this.sessionOf(term);
    const next = this.pick(term);
    if (!next || next === this.path) return false;
    const mine = this.candidates().find((f) => f.path === this.path);
    if (mine && Date.now() - mine.modified < 60000) return false;
    const before = this.blocks.length;
    await this.load(next);
    if (before) this.blocks.unshift({ kind: "note", text: "New session", off: this.first, key: `new-${this.first}` });
    this.toEnd();
    return true;
  }

  // This project's earlier sessions, newest first, each with its first message.
  async listSessions() {
    const files = this.candidates().filter((f) => !f.deep).slice(0, 30);
    const out = [];
    for (const f of files) {
      const r = await exec("head", ["-c", "60000", f.path]).catch(() => null);
      let first = "";
      const text = r?.stdout ?? "";
      try {
        const blocks = f.path.endsWith(".json") ? decodeJson(text) : decodeLines(this.kind, text.split("\n").slice(0, -1), 0);
        first = blocks.find((b) => b.kind === "user")?.text ?? "";
      } catch {}
      out.push({ path: f.path, modified: f.modified, first: first.replace(/\s+/g, " ").slice(0, 120) });
    }
    return out;
  }

  toggleSessions(cx) {
    this.browsing = !this.browsing;
    this.diagnosing = false;
    if (!this.browsing) return cx.notify();
    cx.spawn(async (cx) => {
      this.sessions = null;
      cx.notify();
      this.sessions = await this.listSessions();
      cx.notify();
    });
  }

  // Shows the session here and has the agent continue it (/resume <id>; a fork
  // without ids opens its own resume list in the terminal).
  resume(f, cx) {
    this.browsing = false;
    const id = f.path.endsWith(".jsonl") ? idOf(f.path) : null;
    this.resumed = { from: this.sid };
    setShared(MANUAL, { ...(shared(MANUAL) ?? {}), [this.address]: f.path });
    cx.spawn(async (cx) => {
      await this.load(f.path);
      this.toEnd();
      cx.notify();
      if (this.address) await hc(["send", this.address, id ? `/resume ${id}` : "/resume"]).catch(() => null);
    });
  }

  force(kind, cx) {
    setShared(FORCED, { ...(shared(FORCED) ?? {}), [this.address]: kind });
    this.note = null;
    cx.spawn(async (cx) => { await this.attach(); this.toEnd(); cx.notify(); });
  }

  // What the chat knows and where it looked, to copy into a message when it shows nothing.
  diagnostics() {
    const term = this.term();
    const fg = term?.foreground;
    const lines = [
      `Finch chat diagnostics`,
      `terminal: ${this.address ?? "-"}  kind: ${this.kind ?? "-"}  note: ${this.note ?? "-"}`,
      `program: ${term?.program?.key ?? "-"}  status app: ${term?.report?.app ?? "-"}  title: ${term?.title ?? "-"}`,
      `foreground: ${fg?.name ?? "-"} pid ${fg?.pid ?? "-"}  ${(fg?.argv ?? []).join(" ")}`,
      `cwd: ${fg?.cwd ?? term?.cwd ?? "-"}`,
      `session id: ${this.sid ?? "-"}  started: ${term ? new Date(this.startedMs(term) ?? 0).toISOString() : "-"}`,
      `showing: ${this.path ?? "-"}`,
      `folders: ${this.bases().join(", ")}`,
      ...(this.dirs?.dirs ?? []).map((d) => `  looks in ${d.dir}${d.deep ? " (any chats folder)" : ""}`),
      `logs found:`,
      ...this.candidates().slice(0, 8).map((f) => `  ${new Date(f.modified).toISOString()} ${f.size}b ${f.path}`),
    ];
    return lines.join("\n");
  }

  choose(cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: "Use this log" }).catch(() => null);
      if (!files?.length) return;
      setShared(MANUAL, { ...(shared(MANUAL) ?? {}), [this.address]: files[0] });
      await this.load(files[0]);
      this.toEnd();
      cx.notify();
    });
  }

  earlier() {
    if (!this.path || this.format === "json" || this.first <= 0 || this.blocks.length >= BROWSE) return;
    try {
      const r = fileBefore(this.path, this.first, PAGE);
      const older = fold([], this.take(decodeLines(this.kind, r.lines, r.start)));
      this.blocks = older.concat(this.blocks);
      this.first = r.start;
      this.atEnd = false;
    } catch {}
  }

  isAtEnd() {
    try {
      const o = this.scroll.offset();
      const v = this.scroll.viewport_size();
      const c = this.scroll.content_size();
      if (!c.height) return true;
      return o.y + v.height >= c.height - 40;
    } catch {
      return true;
    }
  }

  toEnd() {
    this.atEnd = true;
    // Child 0 is the "Show earlier" row; the blocks follow it.
    this.scroll.scroll_to_item(this.blocks.length);
  }

  // The models the agent can switch to: GigaCode's from its token file (as the
  // + menu lists them), Claude Code's aliases.
  async listModels() {
    if (this.kind === "claude") return ["opus", "sonnet", "haiku"];
    const names = [];
    for (const base of this.bases()) {
      try {
        const cfg = JSON.parse((await readTextFile(`${home()}${base.slice(1)}/gigacode_token.json`)) ?? "{}").config ?? {};
        names.push(...[...(cfg.chat?.models ?? []), ...(cfg.agent?.models ?? [])].map((m) => m?.model ?? m?.name ?? m?.id));
      } catch {}
      try {
        const st = JSON.parse((await readTextFile(`${home()}${base.slice(1)}/settings.json`)) ?? "{}");
        for (const list of Object.values(st.modelProviders ?? {})) for (const m of Array.isArray(list) ? list : []) names.push(m?.id ?? m?.name);
      } catch {}
    }
    if (this.model) names.unshift(this.model);
    return [...new Set(names.filter((n) => typeof n === "string" && n))];
  }

  pickModel(cx) {
    this.picking = !this.picking;
    if (!this.picking) return cx.notify();
    cx.spawn(async (cx) => {
      this.models = await this.listModels();
      cx.notify();
    });
  }

  // Switches with the agent's own /model command; the next answers show the new one.
  setModel(m, cx) {
    this.picking = false;
    if (!this.address || m === this.model) return cx.notify();
    this.model = m;
    cx.spawn(async (cx) => {
      await hc(["send", this.address, `/model ${m}`]).catch(() => null);
      cx.notify();
    });
  }

  send(cx) {
    const text = this.input.value().trim();
    if (!text || !this.address) return;
    this.input.set_value("");
    cx.spawn(async (cx) => {
      await hc(["send", this.address, text]).catch(() => null);
      this.follow();
      this.toEnd();
      cx.notify();
    });
  }

  keys(cx, ...keys) {
    if (!this.address) return;
    cx.spawn(async () => {
      await hc(["keys", this.address, ...keys]).catch(() => null);
    });
  }

  // Pieces ---------------------------------------------------------------

  button(t, id, label, onClick, primary) {
    return div()
      .id(id)
      .px(10)
      .py(4)
      .rounded(7)
      .cursor_pointer()
      .text_size(12.5)
      .when(Boolean(primary), (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold().hover((s) => s.opacity(0.9)))
      .when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_click(onClick)
      .child(label);
  }

  mono(t, id, text) {
    return div()
      .w_full()
      .p(8)
      .rounded(6)
      .bg(t.background)
      .text_size(12)
      .font_family(settings().font_family ?? "JetBrains Mono")
      .text_color(t.muted)
      .child(TextView.markdown(id, "```\n" + text.replace(/```/g, "ˋˋˋ") + "\n```").selectable(true));
  }

  block(t, b) {
    const key = b.key;
    if (b.kind === "user") {
      return h_flex()
        .w_full()
        .justify_end()
        .child(div().max_w(640).px(12).py(8).rounded(10).bg(t.raised).border_1().border_color(t.border).text_size(13.5).text_color(t.foreground).child(TextView.markdown(`u-${key}`, b.text).selectable(true)));
    }
    if (b.kind === "assistant") {
      return div().w_full().text_size(13.5).text_color(t.foreground).child(TextView.markdown(`a-${key}`, b.text).selectable(true));
    }
    if (b.kind === "note") {
      return h_flex().w_full().justify_center().child(div().px(10).py(2).rounded(8).bg(t.raised).text_size(11.5).text_color(t.dim).child(b.text));
    }
    const open = this.open.has(key);
    const toggle = (_e, cx) => {
      if (open) this.open.delete(key);
      else this.open.add(key);
      cx.notify();
    };
    if (b.kind === "thinking") {
      return v_flex()
        .w_full()
        .gap(4)
        .child(h_flex().id(`th-${key}`).gap(6).items_center().cursor_pointer().text_size(12).text_color(t.dim).hover((s) => s.text_color(t.muted)).on_click(toggle)
          .child(open ? "▾" : "▸")
          .child("Thinking"))
        .when(open, (el) => el.child(div().pl(14).text_size(12.5).text_color(t.muted).child(TextView.markdown(`t-${key}`, b.text).selectable(true))));
    }
    // A tool call.
    const running = b.result == null;
    const dot = running
      ? svg(W("spinner")).size(11).text_color(t.working).spin(900)
      : div().size(7).rounded(4).bg(b.error ? t.blocked : t.done);
    return v_flex()
      .w_full()
      .rounded(8)
      .border_1()
      .border_color(b.error ? t.blocked : t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .id(`tool-${key}`)
          .px(10)
          .py(6)
          .gap(8)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click(toggle)
          .child(h_flex().w(12).justify_center().child(dot))
          .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.foreground).child(b.name ?? "tool"))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(summary(b)))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(open ? "▾" : "▸")),
      )
      .when(open, (el) =>
        el.child(
          v_flex()
            .px(10)
            .pb(10)
            .gap(6)
            .child(div().text_size(11).text_color(t.dim).child("Input"))
            .child(this.mono(t, `in-${key}`, clip(JSON.stringify(b.input ?? {}, null, 2), 3000)))
            .when(!running, (el) => el.child(div().text_size(11).text_color(b.error ? t.blocked : t.dim).child(b.error ? "Error" : "Result")).child(this.mono(t, `out-${key}`, b.result || "(empty)"))),
        ),
      );
  }

  empty(t, text) {
    return v_flex().size_full().items_center().justify_center().p(24).gap(8).child(div().max_w(420).text_size(13).text_color(t.muted).text_center().child(text));
  }

  render(cx) {
    const t = theme();
    // Finch: a prompt sent here from the Prompts panel lands in the composer.
    const insert = shared("finch.chat.insert");
    if (insert?.at && insert.at !== this.inserted) {
      const first = this.inserted === undefined;
      this.inserted = insert.at;
      if (!first) {
        const now = this.input.value();
        this.input.set_value(now ? `${now}\n${insert.text}` : insert.text);
      }
    }
    const term = this.term();
    const agent = agents().find((a) => a.address === this.address);
    const status = agent?.status ?? null;
    const name = term?.program?.name ?? "Agent";
    const statusLabel = { working: "Working", blocked: "Needs you", done: "Done", idle: "Idle" }[status] ?? null;
    const ended = Boolean(this.address) && !term && this.note !== "no-terminal" && (this.seen || Date.now() - this.born >= 15000);
    const statusColor = { working: t.working, blocked: t.blocked, done: t.done, idle: t.idle }[status] ?? t.dim;

    // Wraps onto a second line in a narrow pane rather than cutting buttons off.
    const header = h_flex()
      .flex_none()
      .flex_wrap()
      .min_h(38)
      .py(4)
      .px(12)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(name))
      .when(Boolean(this.model) || Boolean(term), (el) => el.child(h_flex().id("chat-model").gap(4).px(6).py(1).rounded(5).border_1().border_color(this.picking ? t.accent : t.border)
        .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => this.pickModel(cx))
        .child(this.model ?? "Model").child(div().text_size(9).child("▾"))))
      .when(Boolean(statusLabel), (el) => el.child(h_flex().gap(5).items_center().child(div().size(6).rounded(3).bg(statusColor)).child(div().text_size(12).text_color(t.muted).child(statusLabel))))
      .child(div().flex_1().min_w(0))
      .when(Boolean(this.path), (el) => el.child(this.button(t, "chat-end", "Latest", (_e, cx) => { this.toEnd(); cx.notify(); })))
      .when(Boolean(this.kind), (el) => el.child(this.button(t, "chat-sessions", "Sessions", (_e, cx) => this.toggleSessions(cx))))
      .child(this.button(t, "chat-diag", "?", (_e, cx) => { this.diagnosing = !this.diagnosing; this.browsing = false; cx.notify(); }))
      .when(ended, (el) => el.child(div().text_size(12).text_color(t.dim).child("Session ended")))
      .when(Boolean(term), (el) => el
        .child(this.button(t, "chat-terminal", "Terminal", () => run("agent.view", { terminal: this.address, view: "terminal" })))
        .child(this.button(t, "chat-both", "Both", () => run("agent.view", { terminal: this.address, view: "both" }))));

    const models = this.picking ? h_flex().flex_none().flex_wrap().gap(5).px(12).py(8).border_b(1).border_color(t.border).bg(t.chrome)
      .child(div().text_size(11.5).text_color(t.dim).child("Switch the model:"))
      .children((this.models ?? []).map((m) => div().id(`chat-m-${m}`).px(8).py(2).rounded(5).text_size(11.5).cursor_pointer()
        .border_1().border_color(m === this.model ? t.accent : t.border).text_color(t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.setModel(m, cx)).child(m)))
      .when(!(this.models ?? []).length, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("No models listed; type /model in the terminal."))) : null;

    const sessions = this.browsing ? v_flex().flex_none().max_h(260).border_b(1).border_color(t.border).bg(t.chrome)
      .child(h_flex().px(12).pt(8).pb(4).gap(8).child(div().flex_1().text_size(11.5).text_color(t.dim).child("Sessions in this project — click one to continue it"))
        .child(this.button(t, "chat-pick2", "Other file…", (_e, cx) => { this.browsing = false; this.choose(cx); })))
      .child(v_flex().id("chat-sessions-list").flex_1().min_h(0).overflow_y_scroll().px(6).pb(6)
        .when(this.sessions === null, (el) => el.child(div().px(6).py(4).text_size(12).text_color(t.dim).child("Reading…")))
        .when(Array.isArray(this.sessions) && !this.sessions.length, (el) => el.child(div().px(6).py(4).text_size(12).text_color(t.dim).child("No sessions found in this project's folders.")))
        .children((this.sessions ?? []).map((f, i) => h_flex().id(`chat-s-${i}`).px(6).py(4).gap(8).rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
          .when(f.path === this.path, (el) => el.bg(t.selected))
          .on_click((_e, cx) => this.resume(f, cx))
          .child(div().flex_none().w(96).text_size(11).text_color(t.dim).child(new Date(f.modified).toLocaleString().slice(0, 17)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(f.first || f.path.split("/").pop()))))) : null;
    const diag = this.diagnosing ? (() => {
      const text = this.diagnostics();
      return v_flex().flex_none().max_h(300).p(10).gap(6).border_b(1).border_color(t.border).bg(t.chrome)
        .child(h_flex().gap(8).child(div().flex_1().text_size(11.5).text_color(t.dim).child("What the chat sees. Copy it into a message if the chat stays empty."))
          .child(this.button(t, "chat-diag-copy", "Copy", (_e, cx) => { cx.write_to_clipboard(text); notify({ title: "Copied", level: "info" }); })))
        .child(div().id("chat-diag-text").flex_1().min_h(0).overflow_y_scroll().child(this.mono(t, "chat-diag-md", text)));
    })() : null;

    let body;
    if ((ended || this.note === "ended") && !this.blocks.length) body = this.empty(t, "The agent's session has ended. Close this chat, or start the agent again.");
    else if (this.note === "no-terminal") body = this.empty(t, "This chat isn't tied to a terminal. Open it from an agent's terminal with ⌘⇧J (Ctrl+Shift+J).");
    else if (this.note === "unsupported") body = v_flex().size_full().items_center().justify_center().p(24).gap(10)
      .child(div().max_w(460).text_size(13).text_color(t.muted).text_center().child("Chat view supports Claude Code and GigaCode (and Qwen Code). Finch doesn't see which agent this terminal runs."))
      .child(h_flex().gap(6)
        .child(this.button(t, "chat-as-giga", "Read it as GigaCode", (_e, cx) => this.force("gigacode", cx), true))
        .child(this.button(t, "chat-as-claude", "As Claude Code", (_e, cx) => this.force("claude", cx))));
    else if (this.note === "waiting") body = v_flex().size_full().items_center().justify_center().p(24).gap(10)
      .child(div().max_w(520).text_size(13).text_color(t.muted).text_center().child("Waiting for the agent's session log. It appears after the first message."))
      .child(div().text_size(11.5).text_color(t.dim).child("Looking in:"))
      .children((this.dirs?.dirs ?? []).map((d) => div().max_w(560).truncate().text_size(11).font_family(settings().font_family ?? "JetBrains Mono").text_color(t.dim).child(d.dir)))
      .child(this.button(t, "chat-pick", "Choose the log file…", (_e, cx) => this.choose(cx)));
    else if (this.note === "unreadable") body = this.empty(t, `Cannot read the session log: ${this.error ?? ""}`);
    else {
      const more = this.first > 0 && this.blocks.length < BROWSE;
      body = v_flex()
        .relative()
        .flex_1()
        .min_h(0)
        .child(
          v_flex()
            .id("chat-scroll")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(this.scroll)
            .px(14)
            .py(12)
            .gap(12)
            .child(
              h_flex().w_full().justify_center().child(
                more
                  ? this.button(t, "chat-earlier", "Show earlier", (_e, cx) => { this.earlier(); cx.notify(); })
                  : div().text_size(11.5).text_color(t.dim).child(this.first > 0 ? "Older messages are in the log file" : "Start of the session"),
              ),
            )
            .children(this.blocks.map((b) => this.block(t, b))),
        )
        .child(Scrollbar.vertical("chat-scroll").absolute().inset_0());
    }

    const composer = v_flex()
      .flex_none()
      .p(10)
      .gap(8)
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      // Finch: files and images dropped here go in as their paths.
      .child(div().id("chat-drop").rounded(8).border_1().border_color(t.input).bg(t.background).px(8).py(6)
        .on_drop((e, cx) => {
          const paths = (e.paths ?? []).map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
          if (!paths) return;
          const now = this.input.value();
          this.input.set_value(now ? `${now} ${paths}` : paths);
          cx.notify();
        })
        .child(Textarea.new(this.input).h(64)))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .when(status === "blocked", (el) =>
            el.child(div().text_size(12).text_color(t.blocked).child("Answer:"))
              .child(this.button(t, "chat-k1", "1", (_e, cx) => this.keys(cx, "1")))
              .child(this.button(t, "chat-k2", "2", (_e, cx) => this.keys(cx, "2")))
              .child(this.button(t, "chat-k3", "3", (_e, cx) => this.keys(cx, "3")))
              .child(this.button(t, "chat-esc", "Esc", (_e, cx) => this.keys(cx, "esc"))),
          )
          .child(div().flex_1())
          .when(status === "working", (el) => el.child(this.button(t, "chat-stop", "Stop", (_e, cx) => this.keys(cx, "esc"))))
          .child(this.button(t, "chat-send", "Send", (_e, cx) => this.send(cx), true)),
      );

    return v_flex().id("chat").size_full().bg(t.background).child(header).when(Boolean(models), (el) => el.child(models)).when(Boolean(sessions), (el) => el.child(sessions)).when(Boolean(diag), (el) => el.child(diag)).child(body).child(composer);
  }
}
