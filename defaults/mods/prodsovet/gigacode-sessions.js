// Finch: continue an earlier GigaCode CLI session where a session starts (Open project,
// the project's + menu): the folder's sessions, newest first, each with what the person
// first asked; "New session" stays the default. GigaCode keeps a folder's sessions in
// ~/.gigacode/projects/<folder>/chats (read by the app: src/gigacode.rs).
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { exec, gigacodeSessions, props, closeOverlay, theme, spaces } from "finch";
import { L, radius, appearance, fontSize } from "./appearance.js";
import { px } from "./agency.js";
import { mono, kbd, projectTile } from "./project-ui.js";
import { workspace, newTerminal } from "./filesystem.js";
import { leaf } from "./project-model.js";

export const isGigacode = (a) => Boolean(a?.key) && (a.key === "gigacode" || a.key.startsWith("gigacode-"));

// Whether this GigaCode build takes --resume <id> (asked once per command and machine).
const RESUMES = new Map();
async function takesResume(agent, on) {
  const key = `${on ?? ""}|${agent.run.join(" ")}`;
  if (!RESUMES.has(key)) {
    let ok = false;
    try {
      const r = await exec(agent.run[0], [...agent.run.slice(1), "--help"], { on, timeout: 20000 });
      ok = /--resume\b/.test(`${r.stdout}\n${r.stderr}`);
    } catch {}
    RESUMES.set(key, ok);
  }
  return RESUMES.get(key);
}

// How to start `agent` in session `id`: `gigacode --resume <id>`, or, for a build without
// it, plain `gigacode` with "/resume <id>" as its first message. No id: a new session.
export async function resumeLaunch(agent, id, on = null) {
  if (!id) return { argv: agent.run };
  return (await takesResume(agent, on)) ? { argv: [...agent.run, "--resume", id] } : { argv: agent.run, task: `/resume ${id}` };
}

export function ago(ms) {
  const m = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (m < 60) return m < 1 ? L("now", "сейчас") : L(`${m} min ago`, `${m} мин назад`);
  const h = Math.floor(m / 60);
  if (h < 24) return L(`${h} h ago`, `${h} ч назад`);
  const d = Math.floor(h / 24);
  return d === 1 ? L("yesterday", "вчера") : L(`${d} days ago`, `${d} дн. назад`);
}

// The folder's sessions as a list to pick from: "New session" first, a search when there
// are many. `chosen` is the picked session's id, or null for a new one.
export class SessionChooser {
  constructor(id) {
    this.id = id;
    this.folder = null;
    this.list = null;
    this.chosen = null;
    this.open = false;
    this.search = InputState.new({ value: "", placeholder: L("Search by the first message…", "Поиск по первому сообщению…") });
  }

  // Reads `folder`'s sessions (again only when the folder changed). Local folders only.
  load(folder, cx) {
    const f = (folder ?? "").trim().replace(/\/+$/, "");
    if (f === this.folder) return;
    this.folder = f;
    this.list = null;
    this.chosen = null;
    if (!f.startsWith("/")) { this.list = []; return; }
    const asked = f;
    cx.spawn(async (cx) => {
      let found = [];
      try { found = await gigacodeSessions(asked, 60); } catch {}
      if (this.folder !== asked) return;
      this.list = found;
      cx.notify();
    });
  }

  picked() {
    return (this.list ?? []).find((s) => s.id === this.chosen) ?? null;
  }

  row(t, s, i, cx) {
    const on = (s?.id ?? null) === this.chosen;
    return h_flex().id(`${this.id}-s-${i}`).px(10).py(6).gap(9).items_start().cursor_pointer()
      .when(on, (el) => el.bg(t.raised)).hover((h) => h.bg(t.hover))
      .on_click((_e, cx) => { this.chosen = s?.id ?? null; this.open = false; cx.notify(); })
      .child(div().mt(4).size(7).flex_none().rounded(4).bg(s ? t.dim : t.done))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(fontSize("agents.secondary")).text_color(t.foreground).child(s ? s.first : L("New session", "Новая сессия")))
        .child(div().truncate().font_family(mono()).text_size(10).text_color(t.dim)
          .child(s ? [s.branch, size(s.size)].filter(Boolean).join(" · ") : L("empty, as GigaCode starts", "пустая, как обычный запуск"))))
      .child(div().flex_none().font_family(mono()).text_size(10).text_color(t.dim).child(s ? ago(s.modified) : L("default", "по умолчанию")));
  }

  view(t, cx) {
    const list = this.list ?? [];
    const pick = this.picked();
    const head = h_flex().id(`${this.id}-head`).h(36).px(10).gap(8).items_center().rounded(radius(6)).border_1()
      .border_color(this.open ? t.input : t.border).bg(t.background).cursor_pointer()
      .on_click((_e, cx) => { this.open = !this.open; cx.notify(); })
      .child(div().size(7).flex_none().rounded(4).bg(pick ? t.dim : t.done))
      .child(div().flex_1().min_w(0).truncate().text_size(fontSize("agents.secondary")).text_color(t.foreground)
        .child(pick ? pick.first : L("New session", "Новая сессия")))
      .when(Boolean(pick), (el) => el.child(div().flex_none().font_family(mono()).text_size(10).text_color(t.dim).child(ago(pick.modified))))
      .child(svg(px(this.open ? "fold-down" : "fold-right")).size(13).flex_none().text_color(t.dim));
    if (!this.open) return head;
    const q = this.search.value().trim().toLowerCase();
    const shown = list.filter((s) => !q || `${s.first} ${s.branch ?? ""}`.toLowerCase().includes(q));
    return v_flex().gap(4).child(head)
      .child(v_flex().rounded(radius(6)).border_1().border_color(t.input).bg(t.background).overflow_hidden()
        .when(list.length > 6, (el) => el.child(h_flex().h(32).px(10).gap(8).items_center().border_b(1).border_color(t.border)
          .child(svg(px("search")).size(13).flex_none().text_color(t.dim))
          .child(Input.new(this.search).flex_1().min_w(0).h_full().text_size(12))))
        .child(v_flex().id(`${this.id}-list`).max_h(232).overflow_y_scrollbar()
          .child(this.row(t, null, "new", cx))
          .children(shown.map((s, i) => this.row(t, s, i, cx)))));
  }
}

function size(bytes) {
  if (!bytes) return "";
  return bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

// The + menu's "Continue a GigaCode session…": the project's sessions; a pick opens it in
// a new tab of the project (props: { space, agent }).
export class ResumeDialog {
  init(_p, cx) {
    const p = props() ?? {};
    this.space = spaces().find((s) => s.id === p.space) ?? spaces().find((s) => s.active);
    this.agent = p.agent;
    this.chooser = new SessionChooser("resume");
    this.chooser.open = true;
    this.chooser.load(workspace(this.space?.id).cwd, cx);
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  start(cx) {
    const s = this.chooser.picked();
    const space = this.space;
    cx.spawn(async () => {
      const go = await resumeLaunch(this.agent, s?.id ?? null, space?.machine ?? null);
      closeOverlay(props().overlay);
      newTerminal("tab", space?.id, go.argv, this.agent.name, go.task);
    });
  }

  render(cx) {
    const t = theme();
    const cwd = workspace(this.space?.id).cwd || "";
    const list = this.chooser.list;
    return v_flex().id("resume-dialog").track_focus(this.handle).size_full().bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .child(h_flex().h(46).flex_none().px(18).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().font_family(mono()).text_size(fontSize("files.body")).font_weight(appearance().weights.semibold).child(L("CONTINUE A SESSION", "ПРОДОЛЖИТЬ СЕССИЮ")))
        .child(div().flex_1())
        .child(kbd(t, "Esc")))
      .child(v_flex().flex_1().min_h(0).px(18).pt(14).pb(14).gap(10)
        .child(h_flex().gap(8).items_center().min_w(0)
          .child(projectTile(t, this.space, leaf(cwd), 20))
          .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(11).text_color(t.dim).child(cwd)))
        .when(list === null, (el) => el.child(div().text_size(12).text_color(t.dim).child(L("Reading sessions…", "Читаю сессии…"))))
        .when(Array.isArray(list) && list.length === 0, (el) => el.child(div().text_size(12).text_color(t.dim).child(L("No earlier GigaCode sessions in this folder.", "В этой папке ещё не было сессий GigaCode."))))
        .child(div().flex_1().min_h(0).child(this.chooser.view(t, cx)))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1())
          .child(h_flex().id("resume-start").h(36).px(14).gap(7).items_center().rounded(radius(6)).bg(t.solid).text_color(t.solid_foreground)
            .font_weight(appearance().weights.semibold).text_size(fontSize("agents.secondary")).cursor_pointer().hover((s) => s.opacity(0.88))
            .on_click((_e, cx) => this.start(cx))
            .child(this.chooser.picked() ? L("Continue", "Продолжить") : L("Start new", "Начать новую"))
            .child(svg(px("go")).size(15).flex_none()))));
  }
}
