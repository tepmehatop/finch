// Finch: permissions for GigaCode CLI that stick. GigaCode asks before running a command
// or editing a file, and its own "always allow" doesn't hold (its settings.json allow
// list is locked). Finch keeps the person's rules and answers for them.
//
// Two roles, one mod:
// - the watcher (a floating block in every layout): while a GigaCode agent waits on a
//   permission dialog, reads it from the screen (rules.js). A rule decides: "allow" picks
//   the dialog's "allow once", "deny" presses Esc. Without a rule, a card in the corner
//   asks: once, always in this project, always everywhere, or no; the choice is answered
//   in the terminal and kept as a rule. Every question goes into the log. The card belongs
//   to the waiting agent, not to what's shown: it stays while you switch sessions, until
//   the question is answered (here or in the terminal) or closed with ✕. Settings › Mods
//   turns the cards off (rules still answer), or the whole thing.
// - the panel (props.role "panel", in the tab bar's More): the rules (allow/deny, a
//   pattern with *, this project or all), adding one, and the recent questions.
// Rules and log live in shared state ("finch.permissions.*"), the same in every layout.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { agents, checking, exec, focused, hc, notify, props, run, setShared, shared, terminals, theme } from "finch";
import { decideFor, manual, patternFor, readDialog } from "./rules.js";
// Finch: sessions muted from their menu (Settings › Alerts lists them).
const muted = (address) => Boolean(address && (shared("finch.alerts.muted") ?? {})[address]);

const RULES = "finch.permissions.rules";
const LOG = "finch.permissions.log";
const AUTO = "finch.permissions.auto"; // answer by the rules (default on)
const CARD = "finch.permissions.card"; // ask in the corner when no rule decides (default on)
const LOG_MAX = 100;
const CHECK_MS = 800;

const rules = () => (Array.isArray(shared(RULES)) ? shared(RULES) : []);
const log = () => (Array.isArray(shared(LOG)) ? shared(LOG) : []);
const leaf = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p;
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const isGigacode = (t) => {
  const keys = [t?.program?.key, t?.report?.app, t?.foreground?.name, ...(t?.foreground?.argv ?? []), ...(t?.argv ?? [])];
  return keys.some((k) => /(^|\/)(gigacode[\w-]*|gcli)$/.test(String(k ?? ""))) || /^gigacode/.test(String(t?.program?.key ?? ""));
};

function addLog(entry) {
  setShared(LOG, [{ at: Date.now(), ...entry }, ...log()].slice(0, LOG_MAX));
}
export function addRule(rule) {
  const same = (r) => r.scope === rule.scope && (r.project ?? null) === (rule.project ?? null) && r.tool === rule.tool && r.pattern === rule.pattern;
  setShared(RULES, [{ id: newId(), added: Date.now(), hits: 0, ...rule }, ...rules().filter((r) => !same(r))]);
}

// A folder's project: its repository's top folder, else the folder (asked once each).
const TOPS = new Map();
async function projectOf(cwd) {
  if (!cwd) return null;
  if (!TOPS.has(cwd)) {
    let top = cwd;
    try { const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 }); if (r.code === 0 && r.stdout.trim()) top = r.stdout.trim(); } catch {}
    TOPS.set(cwd, top);
  }
  return TOPS.get(cwd);
}

export default class Permissions extends View {
  init(_props, cx) {
    this.panel = props()?.role === "panel";
    this.pending = {}; // address → { d, project, name }
    this.handled = {}; // address → { key, at }
    this.dismissed = {}; // address → the question whose card the person closed
    this.input = InputState.new({ value: "", placeholder: "python3 *   git branch*   *" });
    this.scope = "project";
    this.tool = "shell";
    if (checking()) return;
    if (this.panel) {
      cx.timer.every(2000, (cx) => cx.spawn(async (cx) => { this.project = await projectOf(this.focusedCwd()); cx.notify(); }));
      cx.spawn(async (cx) => { this.project = await projectOf(this.focusedCwd()); cx.notify(); });
      return;
    }
    cx.timer.every(CHECK_MS, (cx) => { if (this.busy) return; this.busy = true; cx.spawn(async (cx) => { try { await this.watch(cx); } finally { this.busy = false; } }); });
  }

  on() {
    return (shared("finch.mods") ?? {}).permissions !== false;
  }

  focusedCwd() {
    const f = focused();
    const t = terminals().find((x) => x.address === (f?.agent ?? f?.terminal));
    return t?.foreground?.cwd || t?.cwd || f?.cwd || null;
  }

  // ── the watcher ──

  async watch(cx) {
    if (!this.on()) { if (Object.keys(this.pending).length) { this.pending = {}; cx.notify(); } return; }
    const waiting = new Set();
    const byAddress = new Map(terminals().map((t) => [t.address, t]));
    for (const a of agents()) {
      const t = byAddress.get(a.address);
      if (a.status !== "blocked" || !isGigacode(t)) continue;
      const r = await hc(["read", a.address, "--lines", "40"]).catch(() => null);
      const d = readDialog(r?.stdout ?? "");
      if (!d) continue;
      waiting.add(a.address);
      const h = this.handled[a.address];
      if (h && h.key === d.key && Date.now() - h.at < 6000) continue;
      const project = await projectOf(t?.foreground?.cwd || t?.cwd);
      const name = `${a.space_name || leaf(project)}`;
      const guarded = manual(t);
      const rule = shared(AUTO) === false ? null : decideFor(rules(), d, project, guarded);
      if (rule) {
        this.answer(a.address, d, rule.decision === "deny" ? "no" : "once");
        setShared(RULES, rules().map((x) => (x.id === rule.id ? { ...x, hits: (x.hits ?? 0) + 1, last: Date.now() } : x)));
        addLog({ project, tool: d.tool, command: d.command, outcome: rule.decision === "deny" ? "auto-denied" : "auto-allowed", rule: rule.pattern });
        delete this.pending[a.address];
        cx.notify();
        continue;
      }
      if (this.pending[a.address]?.d.key !== d.key) {
        this.pending[a.address] = { d, project, name, guarded };
        addLog({ project, tool: d.tool, command: d.command, outcome: "asked" });
        cx.notify();
      }
    }
    for (const address of Object.keys(this.pending)) {
      if (!waiting.has(address)) { delete this.pending[address]; cx.notify(); }
    }
  }

  // Answers the dialog in the terminal: "once" picks its allow-once option, "no" presses Esc.
  answer(address, d, how) {
    this.handled[address] = { key: d.key, at: Date.now() };
    const once = d.options.find((o) => o.kind === "once");
    if (how === "no" || !once) hc(["keys", address, "esc"]).catch(() => null);
    else hc(["keys", address, String(once.n)]).catch(() => null);
  }

  choose(address, how, cx) {
    const p = this.pending[address];
    if (!p) return;
    const { d, project } = p;
    const option = d.options.find((o) => o.kind === (how === "all" ? "user" : how)) ?? d.options.find((o) => o.kind === "project");
    if (how === "project" || how === "all") {
      addRule({ scope: how === "all" ? "all" : "project", project: how === "all" ? null : project, tool: d.tool, pattern: patternFor(d, option), decision: "allow" });
    }
    addLog({ project, tool: d.tool, command: d.command, outcome: how === "no" ? "denied" : how === "once" ? "allowed-once" : `allowed-${how}` });
    this.answer(address, d, how === "no" ? "no" : "once");
    delete this.pending[address];
    cx.notify();
  }

  card(t, address, p) {
    const btn = (id, label, how, strong = false) => div().id(`perm-${id}-${address}`).px(9).py(5).rounded(6).text_size(12).cursor_pointer()
      .when(strong, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(!strong, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.choose(address, how, cx))
      .child(label);
    return v_flex().id(`perm-card-${address}`).w(400).gap(6)
      .child(h_flex().gap(8).items_center()
        .child(div().size(8).flex_none().bg(t.blocked))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(`GigaCode asks · ${p.name}`))
        .child(div().id(`perm-go-${address}`).text_size(11.5).text_color(t.muted).cursor_pointer().on_click(() => run("agent.focus", { terminal: address })).child("Show"))
        // Hides this question's card; the question stays in the terminal and the log.
        .child(div().id(`perm-x-${address}`).px(3).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { this.dismissed[address] = p.d.key; cx.notify(); }).child("✕")))
      .when(Boolean(p.guarded), (el) => el.child(div().text_size(11.5).text_color(t.working).child("A question in a guarded session: Finch doesn't answer it by a rule")))
      .child(div().px(8).py(5).rounded(5).bg(t.background).text_size(12).font_family("JetBrains Mono").text_color(t.foreground).truncate().child(p.d.command || p.d.tool))
      .child(h_flex().gap(6).flex_wrap()
        .child(btn("once", "Once", "once", true))
        .child(btn("project", "Always in this project", "project"))
        .child(btn("all", "Always everywhere", "all"))
        .child(btn("no", "No", "no")))
      .child(div().id(`perm-never-${address}`).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          setShared(CARD, false);
          notify({ title: "These windows won't show", body: "Rules still answer. Turn them back on in Settings › Mods.", level: "info", timeout: 6000 });
          cx.notify();
        })
        .child("Don't show these windows"));
  }

  // ── the panel ──

  rulesView(t) {
    const list = rules();
    const toggle = (r) => setShared(RULES, rules().map((x) => (x.id === r.id ? { ...x, decision: x.decision === "allow" ? "deny" : "allow" } : x)));
    const remove = (r) => setShared(RULES, rules().filter((x) => x.id !== r.id));
    return v_flex().gap(2)
      .when(list.length === 0, (el) => el.child(div().py(6).text_size(12).text_color(t.dim).child("No rules yet. Answer a question with \"Always…\" or add one above.")))
      .children(list.map((r) => h_flex().id(`perm-r-${r.id}`).gap(8).items_center().py(5).border_b(1).border_color(t.border)
        .child(div().id(`perm-rd-${r.id}`).flex_none().w(78).px(6).py(2).rounded(5).text_size(11).text_center().cursor_pointer()
          .bg(r.decision === "allow" ? t.done + "26" : t.blocked + "26").text_color(r.decision === "allow" ? t.done : t.blocked)
          .on_click((_e, cx) => { toggle(r); cx.notify(); }).child(r.decision === "allow" ? "Allow" : "Deny"))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12.5).font_family("JetBrains Mono").text_color(t.foreground).child(r.pattern))
          .child(h_flex().gap(4).min_w(0).text_size(11).text_color(t.dim)
            .child(div().flex_none().child(r.tool === "*" ? "everything" : r.tool === "shell" ? "commands" : r.tool === "edit" ? "file edits" : r.tool))
            .child(div().flex_none().child("·"))
            .child(div().min_w(0).truncate().child(r.scope === "all" ? "all projects" : leaf(r.project)))
            .when(Boolean(r.hits), (el) => el.child(div().flex_none().child(` · used ${r.hits}`)))))
        .child(div().id(`perm-rx-${r.id}`).px(4).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { remove(r); cx.notify(); }).child("✕"))));
  }

  addView(t) {
    const chip = (id, label, on, act) => div().id(id).px(8).py(3).rounded(10).text_size(11.5).cursor_pointer()
      .when(on, (el) => el.bg(t.foreground).text_color(t.background))
      .when(!on, (el) => el.border_1().border_color(t.border).text_color(t.muted))
      .on_click((_e, cx) => { act(); cx.notify(); }).child(label);
    const add = (decision) => (_e, cx) => {
      const pattern = this.input.value().trim() || "*";
      if (this.scope === "project" && !this.project) return notify({ title: "Focus an agent of the project first", level: "error" });
      addRule({ scope: this.scope, project: this.scope === "project" ? this.project : null, tool: this.tool, pattern, decision });
      this.input.set_value("");
      cx.notify();
    };
    const button = (id, label, act, color) => div().id(id).px(10).py(5).rounded(6).text_size(12).font_semibold().cursor_pointer().bg(color).text_color("#ffffff").hover((s) => s.opacity(0.85)).on_click(act).child(label);
    return v_flex().gap(8)
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(chip("perm-s-p", this.project ? `Project: ${leaf(this.project)}` : "This project", this.scope === "project", () => { this.scope = "project"; }))
        .child(chip("perm-s-a", "All projects", this.scope === "all", () => { this.scope = "all"; }))
        .child(div().w(8))
        .child(chip("perm-t-s", "Commands", this.tool === "shell", () => { this.tool = "shell"; }))
        .child(chip("perm-t-e", "File edits", this.tool === "edit", () => { this.tool = "edit"; }))
        .child(chip("perm-t-a", "Everything", this.tool === "*", () => { this.tool = "*"; })))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.input).bg(t.background)
          .child(Input.new(this.input).flex_1().h_full().text_size(12.5)))
        .child(button("perm-add-allow", "Allow", add("allow"), t.done))
        .child(button("perm-add-deny", "Deny", add("deny"), t.blocked)))
      .child(div().text_size(11).text_color(t.dim).child("* stands for anything: \"python3 *\" is every python3 command, \"*\" is all of them. Empty means *."));
  }

  logView(t) {
    const words = { asked: "asked", "allowed-once": "allowed once", "allowed-project": "allowed in project", "allowed-all": "allowed everywhere", denied: "denied", "auto-allowed": "allowed by a rule", "auto-denied": "denied by a rule" };
    const quick = (e, scope, decision) => (_ev, cx) => {
      const d = { tool: e.tool, command: e.command, roots: [String(e.command ?? "").split(/\s+/)[0]].filter(Boolean) };
      addRule({ scope, project: scope === "project" ? e.project : null, tool: e.tool, pattern: patternFor(d, null), decision });
      cx.notify();
    };
    const link = (id, label, act) => div().id(id).text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(act).child(label);
    const list = log().slice(0, 30);
    return v_flex().gap(2)
      .when(list.length === 0, (el) => el.child(div().py(6).text_size(12).text_color(t.dim).child("No questions yet.")))
      .children(list.map((e, i) => v_flex().id(`perm-l-${i}`).py(5).gap(2).border_b(1).border_color(t.border)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().text_size(11).text_color(t.dim).child(new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_family("JetBrains Mono").text_color(t.foreground).child(e.command || e.tool))
          .child(div().flex_none().text_size(11).text_color(e.outcome?.includes("denied") ? t.blocked : e.outcome === "asked" ? t.working : t.done).child(words[e.outcome] ?? e.outcome)))
        .child(h_flex().gap(12).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(leaf(e.project)))
          .child(link(`perm-lp-${i}`, "Allow in project", quick(e, "project", "allow")))
          .child(link(`perm-la-${i}`, "Allow everywhere", quick(e, "all", "allow")))
          .child(link(`perm-ld-${i}`, "Deny", quick(e, "project", "deny"))))));
  }

  renderPanel(t) {
    const sw = (id, label, key) => {
      const on = shared(key) !== false;
      return h_flex().id(id).gap(8).items_center().cursor_pointer().on_click((_e, cx) => { setShared(key, !on); cx.notify(); })
        .child(div().w(30).h(16).rounded(8).p(2).bg(on ? t.accent : t.hover).child(div().size(12).rounded(6).bg(t.background).when(on, (el) => el.ml(14))))
        .child(div().text_size(12.5).text_color(t.foreground).child(label));
    };
    const section = (title) => div().pt(10).text_size(11.5).font_semibold().text_color(t.dim).child(title);
    return v_flex().id("permissions").size_full().bg(t.surface).overflow_y_scrollbar().p(12).gap(8).text_size(12.5)
      .child(div().font_semibold().text_color(t.foreground).child("GigaCode permissions"))
      .child(div().text_size(11.5).text_color(t.dim).child("Finch answers GigaCode's \"may I run this?\" by these rules, so an answer given once holds."))
      .child(sw("perm-auto", "Answer by the rules", AUTO))
      .child(sw("perm-card", "Ask in the corner when no rule decides", CARD))
      .child(section("Add a rule"))
      .child(this.addView(t))
      .child(section("Rules"))
      .child(this.rulesView(t))
      .child(section("Recent questions"))
      .child(this.logView(t));
  }

  render() {
    const t = theme();
    if (this.panel) return this.renderPanel(t);
    // A guarded session's question is always shown: nothing else answers it.
    const list = Object.entries(this.pending).filter(([address, p]) => this.dismissed[address] !== p.d.key && (p.guarded || (shared(CARD) !== false && !muted(address))));
    if (!list.length) return div();
    return v_flex().gap(10).p(8).children(list.map(([address, p]) => this.card(t, address, p)));
  }
}
