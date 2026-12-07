// Finch: the project guard (docs/project-guard.md). A project asks for GigaCode hooks that
// only its own sessions get (`<project>/.finch/guard.json`); a person turns that on here.
// The core gives each new terminal in a guarded project the variables pointing GigaCode at
// settings built from the version the person approved; this mod is the person's side.
//
// Two roles, one mod:
// - the watcher (a floating block in every layout): every 2 s asks the core how the
//   projects stand (guardProjects) and shows cards in the corner: a project asks to turn
//   its guard on; a new version waits for approval; GigaCode runs in a guarded project
//   without the guard; the built settings were changed outside Finch; the guard can't be
//   given. It also keeps shared "finch.guard.shields" ({ address: on|off|red|error }),
//   which the tab bars draw as a shield.
// - the panel (props.role "panel": palette › Project guard): every project with a manifest,
//   turn on/off, show what is given, check, apply a new version and see what changed.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { agents, checking, focused, guardApprove, guardPreview, guardProjects, guardSet, knownAgents, notify, props, run, setShared, shared, spaces, terminals, theme } from "finch";
import { cardText, cards, inProject, leaf, restartArgv, shields, short, stateText } from "./model.js";

// Finch: Settings › Alerts › Windows in the corner, and sessions muted from their menu.
const cornerOn = (key) => shared(`finch.corner.${key}`) !== false;
const muted = (address) => Boolean(address && (shared("finch.alerts.muted") ?? {})[address]);
const SHIELDS = "finch.guard.shields";
const FOLDERS = "finch.guard.folders"; // folders the person added in the panel
const CHECK_MS = 2000;
const YELLOW = "#d4a72c";

const folders = () => (Array.isArray(shared(FOLDERS)) ? shared(FOLDERS) : []);
const modOn = () => (shared("finch.mods") ?? {}).guard !== false;

// The space a project's sessions live in: the given terminal's (its finch.space label, or
// the agent list's), else any space with a terminal in that folder. Null: none open.
export function spaceOf(root, terminal = null) {
  const list = terminals();
  const own = terminal && list.find((t) => t.address === terminal);
  const label = own?.labels?.["finch.space"];
  const listed = terminal && agents().find((a) => a.address === terminal)?.space;
  if (listed || label) return listed || label;
  const ids = new Set(spaces().map((s) => s.id));
  const near = list.find((t) => inProject(t?.foreground?.cwd || t?.cwd, root) && ids.has(t?.labels?.["finch.space"]));
  return near?.labels?.["finch.space"] ?? null;
}

// A new tab for a project, in the project's own space whatever is shown now; the person
// stays where they are and a note says where it went.
function openInProject(root, terminal, tab) {
  const space = tab.space ?? spaceOf(root, terminal);
  const here = focused()?.space;
  if (!space) return run("space.new", { folder: tab.folder, tab: tab.name, argv: tab.argv });
  run("tab.new", { ...tab, space, focus: space === here });
  if (space !== here) notify({ title: `Started in ${leaf(root)}`, body: tab.name, level: "info", timeout: 5000, action: { name: "space.select", args: { id: space } } });
}

export function openPanel(root = null) {
  run("tab.new", { mod: "guard", name: "Guard", props: { role: "panel", root } });
}

export default class Guard extends View {
  init(_props, cx) {
    this.panel = props()?.role === "panel";
    this.data = { enabled: true, projects: [] };
    this.seen = {}; // card keys the person dealt with (this run of Finch)
    this.confirm = {}; // address → asked to confirm a restart
    this.busy = false;
    this.preview = null; // { root, data } in the panel
    this.add = InputState.new({ value: "", placeholder: "/path/to/project" });
    if (checking()) return;
    const tick = (cx) => {
      if (this.busy) return;
      this.busy = true;
      cx.spawn(async (cx) => { try { await this.refresh(cx); } finally { this.busy = false; } });
    };
    cx.timer.every(this.panel ? 3000 : CHECK_MS, tick);
    tick(cx);
    if (this.panel && props()?.root) this.show(props().root, cx);
  }

  async refresh(cx) {
    if (!this.panel && !modOn()) {
      if (Object.keys(shared(SHIELDS) ?? {}).length) setShared(SHIELDS, {});
      return;
    }
    const list = terminals();
    const wanted = [...folders(), ...list.map((t) => t.foreground?.cwd || t.cwd).filter(Boolean)];
    const data = await guardProjects([...new Set(wanted)]).catch(() => null);
    if (!data) return;
    this.data = data;
    if (!this.panel) {
      const now = shields(list, data.projects);
      if (JSON.stringify(now) !== JSON.stringify(shared(SHIELDS) ?? {})) setShared(SHIELDS, now);
    }
    cx.notify();
  }

  async act(what, root, cx) {
    try {
      if (what === "approve") {
        const r = await guardApprove(root);
        notify({ title: "Guard is on", body: `${leaf(root)} · version ${short(r?.hash)}. New sessions there start under it.`, level: "success", timeout: 5000 });
      } else {
        await guardSet(root, what);
        notify({ title: what === "on" ? "Guard is on" : "Guard is off", body: leaf(root), level: "info", timeout: 4000 });
      }
    } catch (e) {
      notify({ title: "Couldn't change the guard", body: String(e?.message ?? e), level: "error" });
    }
    await this.refresh(cx);
    if (this.preview?.root === root) await this.show(root, cx);
  }

  async show(root, cx) {
    try {
      this.preview = { root, data: await guardPreview(root) };
    } catch (e) {
      this.preview = { root, error: String(e?.message ?? e) };
    }
    cx.notify();
  }

  check(p) {
    if (!p.check?.length) return notify({ title: "The project names no check", body: "Add \"check\" to .finch/guard.json.", level: "info" });
    openInProject(p.root, null, { folder: p.root, name: `check ${p.id}`, argv: p.check });
  }

  async restart(card, cx) {
    let giga = null;
    try { giga = (await knownAgents({ on: null })).find((a) => a.installed && /gigacode/.test(String(a.key ?? a.run?.[0] ?? ""))); } catch {}
    // Finch: the space is read before the old terminal goes, and the new session starts
    // there, not in whatever project is shown when the button is pressed.
    const space = spaceOf(card.root, card.terminal);
    run("terminal.kill", { terminal: card.terminal });
    openInProject(card.root, null, { folder: card.root, name: `GigaCode · ${leaf(card.root)}`, argv: restartArgv(giga?.run), ...(space ? { space } : {}) });
    this.seen[card.key] = true;
    delete this.confirm[card.terminal];
    cx.notify();
  }

  // ── the watcher's cards ──

  card(t, c) {
    const { title, body } = cardText(c);
    const btn = (id, label, act, strong = false) => div().id(`guard-${id}-${c.key}`).px(9).py(5).rounded(6).text_size(12).cursor_pointer()
      .when(strong, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(!strong, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => act(cx))
      .child(label);
    const dismiss = (cx) => { this.seen[c.key] = c.kind === "tampered" ? c.at : true; cx.notify(); };
    const color = c.kind === "unguarded" || c.kind === "tampered" ? t.blocked : c.kind === "error" ? YELLOW : t.done;
    let buttons;
    if (c.kind === "ask") {
      buttons = [btn("on", "Turn on", (cx) => this.act("approve", c.root, cx), true), btn("show", "Show", () => openPanel(c.root)), btn("later", "Not now", dismiss)];
    } else if (c.kind === "changed") {
      buttons = [btn("apply", "Apply", (cx) => this.act("approve", c.root, cx), true), btn("diff", "What changed", () => openPanel(c.root)), btn("later", "Later", dismiss)];
    } else if (c.kind === "unguarded") {
      buttons = this.confirm[c.terminal]
        ? [btn("yes", "Yes, restart", (cx) => this.restart(c, cx), true), btn("no", "Cancel", (cx) => { delete this.confirm[c.terminal]; cx.notify(); })]
        : [btn("restart", "Restart under the guard", (cx) => { this.confirm[c.terminal] = true; cx.notify(); }, true), btn("go", "Show", () => run("agent.focus", { terminal: c.terminal })), btn("later", "Leave it", dismiss)];
    } else {
      buttons = [btn("show", "Show", () => openPanel(c.root)), btn("ok", "OK", dismiss)];
    }
    return v_flex().id(`guard-card-${c.key}`).w(400).gap(6)
      .child(h_flex().gap(8).items_center()
        .child(svg_shield(color, 14))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
        .child(div().id(`guard-x-${c.key}`).px(3).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => dismiss(cx)).child("✕")))
      .when(Boolean(body), (el) => el.child(div().text_size(12).text_color(t.muted).child(body)))
      .when(c.kind === "unguarded" && Boolean(this.confirm[c.terminal]), (el) => el.child(div().text_size(11.5).text_color(t.dim)
        .child("The session there closes; GigaCode starts again in the project and continues it.")))
      .child(h_flex().gap(6).flex_wrap().children(buttons));
  }

  // ── the panel ──

  row(t, p) {
    const [word, tone] = stateText(p);
    const color = { on: t.done, red: t.blocked, error: YELLOW, off: t.dim }[tone] ?? t.dim;
    const btn = (id, label, act, strong = false) => div().id(`guard-${id}-${p.root}`).px(8).py(4).rounded(6).text_size(11.5).cursor_pointer().flex_none()
      .when(strong, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(!strong, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => act(cx)).child(label);
    const on = p.state === "on";
    return v_flex().id(`guard-row-${p.root}`).py(8).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(svg_shield(color, 15))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground).child(p.title || p.id))
          .child(div().truncate().text_size(11).text_color(t.dim).child(p.root)))
        .child(v_flex().flex_none().items_end()
          .child(div().text_size(12).text_color(color).child(word))
          .child(div().text_size(11).text_color(t.dim).child(`${p.approved ? short(p.approved) : "—"} · ${(p.terminals ?? []).length} sessions`))))
      .when(Boolean(p.error || p.manifest_error), (el) => el.child(div().text_size(11.5).text_color(YELLOW).child(String(p.error || p.manifest_error))))
      .when(Boolean(p.changed), (el) => el.child(h_flex().gap(8).items_center().px(8).py(5).rounded(6).bg(t.background)
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground).child(`A new version ${short(p.current)} waits: sessions still start with ${short(p.approved)}.`))
        .child(btn("apply", "Apply new version", (cx) => this.act("approve", p.root, cx), true))
        .child(btn("diff", "What changed", (cx) => this.show(p.root, cx)))))
      .child(h_flex().gap(6).flex_wrap()
        .when(!on && p.state !== "gone", (el) => el.child(btn("on", "Turn on", (cx) => this.act(p.approved ? "on" : "approve", p.root, cx), true)))
        .when(on, (el) => el.child(btn("off", "Turn off", (cx) => this.act("off", p.root, cx))))
        .child(btn("show", "Show", (cx) => this.show(p.root, cx)))
        .when(Boolean(p.check?.length), (el) => el.child(btn("check", "Check", () => this.check(p)))));
  }

  previewView(t) {
    const pv = this.preview;
    if (!pv) return div();
    const mono = (text) => div().text_size(11).font_family("JetBrains Mono").text_color(t.foreground).child(text);
    const section = (title) => div().pt(8).text_size(11.5).font_semibold().text_color(t.dim).child(title);
    const head = h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(`${leaf(pv.root)}: what sessions get`))
      .child(div().id("guard-pv-x").px(4).text_color(t.dim).cursor_pointer().on_click((_e, cx) => { this.preview = null; cx.notify(); }).child("✕"));
    const box = v_flex().id("guard-preview").gap(4).p(10).rounded(8).border_1().border_color(t.border).bg(t.background).child(head);
    if (pv.error) return box.child(div().text_size(12).text_color(t.blocked).child(pv.error));
    const d = pv.data ?? {};
    const lines = (v) => JSON.stringify(v ?? null, null, 2).split("\n").slice(0, 400);
    return box
      .when((d.diff ?? []).length > 0, (el) => el.child(section(`What changed since ${short(d.approved)} → ${short(d.hash)}`))
        .children((d.diff ?? []).flatMap((f) => [
          div().pt(4).text_size(11.5).font_semibold().text_color(t.foreground).child(`${f.path} · ${f.change}`),
          ...f.lines.slice(0, 300).map((l) => div().text_size(11).font_family("JetBrains Mono")
            .text_color(l.startsWith("+") ? t.done : l.startsWith("-") ? t.blocked : t.muted).child(l || " ")),
        ])))
      .when(Boolean(d.approved) && (d.diff ?? []).length === 0, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Same as the approved version.")))
      .child(section("Variables"))
      .children(Object.entries(d.env ?? {}).map(([k, v]) => mono(`${k}=${v}`)))
      .child(section("Settings GigaCode gets"))
      .when(Boolean(d.settings_error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(String(d.settings_error))))
      .children(lines(d.settings).map((l) => mono(l || " ")))
      .child(section("Files in the version"))
      .children((d.files ?? []).map((f) => mono(`${f.path}  ${f.bytes} B  ${String(f.sha256).slice(0, 12)}`)))
      .child(section("Manifest"))
      .children(lines(d.manifest).map((l) => mono(l || " ")));
  }

  renderPanel(t) {
    const enabled = this.data.enabled !== false;
    const list = this.data.projects ?? [];
    const addFolder = (_e, cx) => {
      const path = this.add.value().trim();
      if (!path) return;
      setShared(FOLDERS, [...new Set([...folders(), path])]);
      this.add.set_value("");
      cx.spawn(async (cx) => this.refresh(cx));
    };
    return v_flex().id("guard").size_full().bg(t.surface).overflow_y_scrollbar().p(14).gap(8).text_size(12.5)
      .child(h_flex().gap(8).items_center()
        .child(svg_shield(t.foreground, 16))
        .child(div().flex_1().font_semibold().text_color(t.foreground).child("Project guard")))
      .child(div().text_size(11.5).text_color(t.dim).child("A project can ask for GigaCode hooks for its own sessions only (.finch/guard.json). Sessions run the version you approved; edits in the project wait for your approval."))
      .child(h_flex().id("guard-enabled").gap(8).items_center().cursor_pointer()
        .on_click((_e, cx) => this.act(enabled ? "off" : "on", "*", cx))
        .child(div().w(30).h(16).rounded(8).p(2).bg(enabled ? t.accent : t.hover).child(div().size(12).rounded(6).bg(t.background).when(enabled, (el) => el.ml(14))))
        .child(div().text_size(12.5).text_color(t.foreground).child("Guard projects that ask for it")))
      .when(list.length === 0, (el) => el.child(div().py(8).text_size(12).text_color(t.dim).child("No project here asks for a guard. Open a terminal in one, or add its folder below.")))
      .children(list.map((p) => this.row(t, p)))
      .child(h_flex().gap(6).items_center().pt(4)
        .child(div().flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.input).bg(t.background)
          .child(Input.new(this.add).flex_1().h_full().text_size(12)))
        .child(div().id("guard-add").px(10).py(5).rounded(6).text_size(12).cursor_pointer().border_1().border_color(t.border).text_color(t.foreground)
          .hover((s) => s.bg(t.hover)).on_click(addFolder).child("+ Add folder")))
      .child(this.previewView(t));
  }

  render() {
    const t = theme();
    if (this.panel) return this.renderPanel(t);
    if (!modOn() || !cornerOn("guard")) return div();
    const list = cards(this.data.projects, terminals(), this.seen).filter((c) => !muted(c.terminal));
    if (!list.length) return div();
    return v_flex().gap(10).p(8).children(list.slice(0, 4).map((c) => this.card(t, c)));
  }
}

function svg_shield(color, size) {
  return svg("mods/guard/shield.svg").size(size).flex_none().text_color(color);
}
