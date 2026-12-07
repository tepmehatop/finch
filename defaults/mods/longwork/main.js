// Finch: long tasks (Settings › Mods: Task checklist, Session handover). See model.js.
//
// Two roles, one mod:
// - the watcher (a floating block in every layout): every 5 s reads each GigaCode session's
//   checklist (shared "finch.checklist.counts" = { address: "9/20" }, drawn by the tab bars)
//   and how full its context is; shows a card when one should be handed over (or, in
//   "auto" mode, hands it over between turns), and carries handovers through: asks the old
//   session for the file, waits for it, opens the new session in a new tab.
// - the panel (props.role "panel", in More): the focused session's checklist, its context,
//   and "Hand over to a new session".
// Handovers in progress are shared ("finch.longwork.jobs"), so either role can start one.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, checking, exec, focused, panes, spaces, gigacodeLogById, gigacodeLogOf, gigacodeSession, gigacodeSessions, hc, knownAgents, props, readTextFile, run, setShared, shared, terminals, theme, writeTextFile } from "finch";
import { CHECKLIST, cardText, cards, continuePrompt, dueNow, full, handoverFile, handoverPrompt, handoverReady, limitOf, missingExcludes, parseChecklist, progress } from "./model.js";
// Finch: Settings › Alerts › Windows in the corner, and sessions muted from their menu.
const cornerOn = (key) => shared(`finch.corner.${key}`) !== false;
const muted = (address) => Boolean(address && (shared("finch.alerts.muted") ?? {})[address]);

const COUNTS = "finch.checklist.counts";
const JOBS = "finch.longwork.jobs";
const TICK_MS = 5000;
const WAIT_MS = 15 * 60 * 1000;

const mods = () => shared("finch.mods") ?? {};
export const checklistOn = () => mods().checklist === true;
export const handoverOn = () => mods().handover === true;
const mode = () => (shared("finch.handover.mode") === "auto" ? "auto" : "ask");
const limit = () => limitOf(shared("finch.handover.limit"));
const jobs = () => shared(JOBS) ?? {};
const setJob = (address, job) => {
  const next = { ...jobs() };
  if (job) next[address] = job; else delete next[address];
  setShared(JOBS, next);
};

const isGigacode = (t) => {
  const keys = [t?.program?.key, t?.report?.app, t?.foreground?.name, ...(t?.foreground?.argv ?? []).map((a) => String(a).split("/").pop())];
  return keys.some((k) => typeof k === "string" && (k.startsWith("gigacode") || k === "gcli"));
};
const argAfter = (argv, ...flags) => {
  for (let i = 0; i < (argv?.length ?? 0) - 1; i++) if (flags.includes(argv[i])) return argv[i + 1];
  return null;
};
const folderOf = (t) => t?.cwd || t?.foreground?.cwd || null;

// The session's log, as the Tokens panel finds it.
async function logOf(t) {
  let path = t.foreground?.pid ? gigacodeLogOf(t.foreground.pid) : null;
  const id = argAfter(t.argv, "--resume", "--session-id", "-r") ?? argAfter(t.foreground?.argv, "--resume", "--session-id", "-r");
  if (!path && id) path = gigacodeLogById(id);
  const cwd = t.foreground?.cwd || t.cwd;
  if (!path && cwd) path = (await gigacodeSessions(cwd, 1).catch(() => []))[0]?.path ?? null;
  return path;
}

// Keeps .finch/checklist.md and .finch/handover/ out of `git status` (the repository's own
// exclude file, never .gitignore).
const excluded = new Set();
async function exclude(folder) {
  if (!folder || excluded.has(folder)) return;
  excluded.add(folder);
  const r = await exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { cwd: folder }).catch(() => null);
  const path = r?.code === 0 ? r.stdout.trim() : "";
  if (!path) return;
  const text = await readTextFile(path).catch(() => null);
  const add = missingExcludes(text ?? "");
  if (!add) return;
  await exec("mkdir", ["-p", path.replace(/\/[^/]*$/, "")]).catch(() => null);
  await writeTextFile(path, (text ?? "") + add, text).catch(() => null);
}

/** Asks a session for its handover; the watcher takes it from there. */
export async function startHandover(t) {
  const folder = folderOf(t);
  if (!folder || jobs()[t.address]) return;
  const file = handoverFile(Date.now());
  await exclude(folder);
  await exec("mkdir", ["-p", `${folder}/.finch/handover`]).catch(() => null);
  const r = await hc(["send", t.address, handoverPrompt(file)]).catch(() => null);
  setJob(t.address, r && r.code === 0
    ? { phase: "writing", file, folder, since: Date.now() }
    : { phase: "failed", error: "Finch couldn't write to the session." });
}

export default class Longwork extends View {
  init(_props, cx) {
    this.panel = props()?.role === "panel";
    this.rows = []; // GigaCode sessions: { address, name, context, status, job }
    this.lists = {}; // address → parsed checklist
    this.seen = {};
    this.paths = {};
    this.busy = false;
    this.giga = undefined;
    if (checking()) return;
    const tick = (cx) => {
      if (this.busy) return;
      this.busy = true;
      cx.spawn(async (cx) => { try { await this.refresh(cx); } finally { this.busy = false; } });
    };
    cx.timer.every(this.panel ? 3000 : TICK_MS, tick);
    tick(cx);
  }

  async refresh(cx) {
    const list = this.panel ? [this.target()].filter(Boolean) : terminals().filter(isGigacode);
    if (!checklistOn() && !handoverOn()) {
      if (!this.panel && Object.keys(shared(COUNTS) ?? {}).length) setShared(COUNTS, {});
      this.rows = [];
      cx.notify();
      return;
    }
    const byAddress = new Map(agents().map((a) => [a.address, a]));
    const counts = {};
    const rows = [];
    for (const t of list) {
      const folder = folderOf(t);
      if (checklistOn() && folder) {
        const c = parseChecklist(await readTextFile(`${folder}/${CHECKLIST}`).catch(() => null));
        this.lists[t.address] = c;
        if (c) { counts[t.address] = progress(c); if (!this.panel) await exclude(folder); }
      }
      let context = 0;
      if (handoverOn()) {
        const path = this.paths[t.address] || (this.paths[t.address] = await logOf(t));
        const d = path ? await gigacodeSession(path).catch(() => null) : null;
        context = d?.usage?.context ?? 0;
      }
      const a = byAddress.get(t.address);
      rows.push({ address: t.address, name: a?.tab_name || a?.space_name || "GigaCode", context, status: a?.status ?? null, job: jobs()[t.address], space: a?.space, folder });
    }
    this.rows = rows;
    if (!this.panel) {
      const before = shared(COUNTS) ?? {};
      if (JSON.stringify(before) !== JSON.stringify(counts)) setShared(COUNTS, counts);
      if (handoverOn()) await this.carry(rows);
    }
    cx.notify();
  }

  // The watcher moves handovers along: starts due ones (auto), opens the new session once
  // the file is written, gives up after a while.
  async carry(rows) {
    for (const r of dueNow(rows, limit(), mode())) {
      const t = terminals().find((x) => x.address === r.address);
      if (t) await startHandover(t);
    }
    for (const [address, job] of Object.entries(jobs())) {
      if (job.phase !== "writing") continue;
      const r = rows.find((x) => x.address === address);
      if (!r) { setJob(address, null); continue; }
      if (Date.now() - job.since > WAIT_MS) { setJob(address, { ...job, phase: "failed", error: `GigaCode didn't write ${job.file} in 15 minutes.` }); continue; }
      const text = await readTextFile(`${job.folder}/${job.file}`).catch(() => null);
      if (!handoverReady(text) || r.status === "working") continue;
      if (this.giga === undefined) this.giga = (await knownAgents({ on: null }).catch(() => [])).find((a) => a.installed && (a.key === "gigacode" || a.key?.startsWith("gigacode-"))) ?? null;
      const argv = this.giga?.run ?? ["gigacode"];
      const hasList = Boolean(parseChecklist(await readTextFile(`${job.folder}/${CHECKLIST}`).catch(() => null)));
      // Beside the old session (its space), else in a new space on the project's folder.
      const tab = panes().find((p) => p.terminal === address)?.tab;
      const space = r.space ?? spaces().find((s) => (s.tabs ?? []).some((x) => x.id === tab))?.id;
      const task = continuePrompt(job.file, hasList);
      if (space) run("tab.new", { space, folder: job.folder, name: `${r.name} ›`.slice(0, 40), argv, task });
      else run("space.new", { folder: job.folder, argv, task });
      setJob(address, { ...job, phase: "opened" });
    }
  }

  // The panel's session: the focused one if it runs GigaCode, else the last one shown.
  target() {
    const f = focused();
    const all = terminals();
    const t = all.find((x) => x.address === (f?.agent ?? f?.terminal));
    if (t && isGigacode(t)) { this.address = t.address; return t; }
    return all.find((x) => x.address === this.address) ?? null;
  }

  btn(t, id, label, act, strong = false) {
    return div().id(`lw-${id}`).px(9).py(5).rounded(6).text_size(12).cursor_pointer().flex_none()
      .when(strong, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(!strong, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => act(cx))
      .child(label);
  }

  card(t, c) {
    const { title, body } = cardText(c, limit());
    const dismiss = (cx) => {
      this.seen[c.key] = true;
      if (c.kind === "opened" || c.kind === "failed") setJob(c.address, null);
      cx.notify();
    };
    const go = this.btn(t, `go-${c.key}`, "Show", () => run("agent.focus", { terminal: c.address }));
    const buttons = c.kind === "full"
      ? [this.btn(t, `hand-${c.key}`, "Hand over", (cx) => { const x = terminals().find((y) => y.address === c.address); if (x) cx.spawn(async () => startHandover(x)); this.seen[c.key] = true; }, true), go, this.btn(t, `later-${c.key}`, "Not now", dismiss)]
      : c.kind === "writing"
        ? [go, this.btn(t, `stop-${c.key}`, "Cancel", (cx) => { setJob(c.address, null); cx.notify(); })]
        : [go, this.btn(t, `ok-${c.key}`, "OK", dismiss)];
    const color = c.kind === "failed" ? t.blocked : c.kind === "opened" ? t.done : t.accent;
    return v_flex().id(`lw-card-${c.key}`).w(400).gap(6)
      .child(h_flex().gap(8).items_center()
        .child(div().size(8).flex_none().rounded(4).bg(color))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title)))
      .child(div().text_size(12).text_color(t.muted).child(body))
      .child(h_flex().gap(6).flex_wrap().children(buttons));
  }

  renderPanel(t) {
    const r = this.rows[0];
    const c = r ? this.lists[r.address] : null;
    const off = !checklistOn() && !handoverOn();
    const job = r ? jobs()[r.address] : null;
    const pct = r && limit() ? Math.min(100, Math.round((r.context / limit()) * 100)) : 0;
    return v_flex().id("lw-panel").size_full().p(12).gap(10).overflow_y_scrollbar().text_size(12.5)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Long tasks"))
      .when(off, (el) => el.child(div().text_color(t.dim).child("Turn on Task checklist or Session handover in Settings › Mods.")))
      .when(!off && !r, (el) => el.child(div().text_color(t.dim).child("Focus a GigaCode session.")))
      .when(!off && Boolean(r), (el) => el
        .child(div().truncate().text_color(t.muted).child(r.name))
        .when(checklistOn(), (el) => el
          .child(h_flex().gap(8).items_center()
            .child(div().text_size(11.5).text_color(t.dim).child("Checklist"))
            .child(div().text_size(11.5).text_color(t.foreground).child(c ? progress(c) : "—")))
          .when(Boolean(c?.title), (el) => el.child(div().font_semibold().text_color(t.foreground).child(c.title)))
          .when(Boolean(c), (el) => el.children(c.items.map((i, n) => h_flex().id(`lw-item-${n}`).gap(8).items_start()
            .child(div().flex_none().w(14).text_color(i.done ? t.done : t.dim).child(i.done ? "✓" : "○"))
            .child(div().flex_1().min_w(0).text_color(i.done ? t.dim : t.foreground).child(i.text)))))
          .when(!c, (el) => el.child(div().text_size(12).text_color(t.dim).child("No checklist yet. For a task of more than five steps GigaCode keeps one in .finch/checklist.md."))))
        .when(handoverOn(), (el) => el
          .child(div().pt(6).text_size(11.5).text_color(t.dim).child(`Context at the last request: ${Math.round(r.context / 1000)}K of ${Math.round(limit() / 1000)}K`))
          .child(div().h(6).w_full().rounded(3).bg(t.border).child(div().h_full().rounded(3).w(`${pct}%`).bg(full(r.context, limit()) ? t.blocked : t.accent)))
          .child(job?.phase === "writing"
            ? div().text_color(t.muted).child(`Writing the handover: ${job.file}`)
            : this.btn(t, "hand-now", "Hand over to a new session", (cx) => { const x = terminals().find((y) => y.address === r.address); if (x) cx.spawn(async (cx) => { await startHandover(x); cx.notify(); }); }, true))));
  }

  render() {
    const t = theme();
    if (this.panel) return this.renderPanel(t);
    if (!handoverOn() || !cornerOn("longwork")) return div();
    const list = cards(this.rows, limit(), mode(), this.seen).filter((c) => !muted(c.address));
    if (!list.length) return div();
    return v_flex().gap(10).p(8).children(list.slice(0, 3).map((c) => this.card(t, c)));
  }
}
