// Finch (beta): a task board over GigaCode sessions, in the PA-Advanced Beta layout.
//
// Columns: Queue, In work, Needs you, To review, Done. A card is a task for the shown
// project; "Start" opens GigaCode in a new tab of the project with the card as its first
// message (and how to report back). From then on the card follows its session by itself:
// working → In work, waiting on a question → Needs you, and when the agent marks the task
// done (`hc label $HC_TERMINAL_ID finch.task.state=done finch.task.evidence=…`) → To review,
// where you accept it or send it back with a remark (which goes to the agent).
// Cards live in shared state "board.cards" ({project: cards}). Two roles: the watcher (props.role
// "runner", an invisible float of PA-Advanced Beta) notices every project's done reports while
// the board isn't shown; the board shows and changes the cards.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, TextareaState, Textarea } from "gpui-base";
import { agents, checking, exec, hc, knownAgents, notify, props, run, setShared, shared, spaces, terminals, theme } from "finch";

const CARDS = "board.cards";
const allCards = () => (shared(CARDS) && typeof shared(CARDS) === "object" ? shared(CARDS) : {});
const COLUMNS = [["queue", "Queue"], ["work", "In work"], ["needs", "Needs you"], ["review", "To review"], ["done", "Done"]];
const isGigacode = (a) => Boolean(a?.key) && (a.key === "gigacode" || a.key.startsWith("gigacode-"));
const key = (folder) => folder.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
const ago = (ms) => {
  const m = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`;
};

// What the agent is told with its task: the task, then how to report to the board.
function prompt(card) {
  return [
    `Задача с доски Finch: ${card.title}`,
    card.body ? `\n${card.body}` : "",
    "\nКогда закончишь и проверишь результат, сообщи доске одной командой:",
    `hc label $HC_TERMINAL_ID finch.task.state=done "finch.task.evidence=<чем подтверждается: путь к файлу теста, команда и её результат>"`,
    "Если не можешь закончить без человека — finch.task.state=stuck и \"finch.task.note=<почему>\", и задай вопрос.",
  ].join("\n");
}

export default class Board extends View {
  init(_props, cx) {
    this.folder = null;
    this.path = null;
    this.raw = null;
    this.cards = [];
    this.adding = false;
    this.title = InputState.new({ value: "", placeholder: "Task title (T20: autotest for SMS login)" });
    this.body = TextareaState.new({ placeholder: "What to do, links, acceptance: it is the agent's first message", rows: 5 });
    // One remark field, made here (never in render), shown on the card being sent back.
    this.remark = InputState.new({ value: "", placeholder: "What to fix" });
    this.backing = null; // card id whose "Send back" is open
    this.runner = props()?.role === "runner";
    if (checking()) return;
    if (this.runner) { cx.timer.every(2000, () => this.watch()); return; }
    cx.timer.every(1500, (cx) => cx.spawn(async (cx) => { await this.follow(cx); }));
    cx.spawn(async (cx) => this.follow(cx));
  }

  get cards() { return this.folder ? (allCards()[key(this.folder)] ?? []) : []; }
  set cards(list) { if (this.folder) setShared(CARDS, { ...allCards(), [key(this.folder)]: list }); }

  // The watcher: in every project, a card whose session reported done goes to To review.
  watch() {
    const all = allCards();
    let changed = false;
    const next = {};
    for (const [k, list] of Object.entries(all)) {
      next[k] = list.map((c) => {
        if (c.status !== "work") return c;
        const found = c.terminal ? null : terminals().find((x) => [...(x.argv ?? []), ...(x.foreground?.argv ?? [])].some((a) => String(a).includes(`FINCH_TASK=${c.id}`)));
        const address = c.terminal ?? found?.address ?? null;
        const t = address ? terminals().find((x) => x.address === address && x.state === "live") : null;
        const state = t?.labels?.["finch.task.state"];
        if (state === "done") { changed = true; return { ...c, terminal: address, status: "review", evidence: t.labels["finch.task.evidence"] ?? "", updated: Date.now() }; }
        if (address !== c.terminal) { changed = true; return { ...c, terminal: address }; }
        return c;
      });
    }
    if (changed) setShared(CARDS, { ...allCards(), ...next });
  }

  // The shown project: the active space's repository top folder (else its folder).
  async project() {
    const s = spaces().find((x) => x.active);
    if (!s || s.machine) return null;
    const t = terminals().find((x) => s.tabs.some((tab) => x.labels?.["finch.tab"] === tab.id));
    const folder = t?.foreground?.cwd || t?.cwd || s.folder;
    if (!folder) return null;
    if (this.tops?.[folder]) return this.tops[folder];
    let top = folder;
    try { const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, timeout: 5000 }); if (r.code === 0 && r.stdout.trim()) top = r.stdout.trim(); } catch {}
    this.tops = { ...(this.tops ?? {}), [folder]: top };
    return top;
  }

  async load(folder) { this.folder = folder; }

  // Changes one card of this project.
  patch(id, change) { this.cards = this.cards.map((c) => (c.id === id ? { ...c, ...change, updated: Date.now() } : c)); }

  // Follows the shown project and each card's session: done reports become "To review".
  async follow(cx) {
    const folder = await this.project();
    if (folder !== this.folder) { this.folder = folder ?? null; cx.notify(); }
    if (!folder) return;
    for (const c of this.cards) {
      const t = this.term(c);
      if (c.status === "work" && t?.labels?.["finch.task.state"] === "stuck" && c.note !== t.labels["finch.task.note"]) this.patch(c.id, { note: t.labels["finch.task.note"] ?? "" });
    }
    this.watch();
  }

  term(c) {
    return c.terminal ? terminals().find((t) => t.address === c.terminal && t.state === "live") ?? null : null;
  }

  // The column a card shows in now: its own status, or Needs you while its agent waits.
  column(c) {
    if (c.status !== "work") return c.status;
    const a = agents().find((x) => x.address === c.terminal);
    const t = this.term(c);
    if (a?.status === "blocked" || t?.labels?.["finch.task.state"] === "stuck") return "needs";
    return "work";
  }

  async add(cx) {
    const title = this.title.value().trim();
    if (!title) return;
    const n = 1 + this.cards.reduce((m, c) => Math.max(m, c.n ?? 0), 0);
    this.cards = [...this.cards, { id: `${Date.now().toString(36)}${n}`, n, title, body: this.body.value().trim(), status: "queue", created: Date.now(), updated: Date.now() }];
    this.title.set_value(""); this.body.set_value(""); this.adding = false;
    cx.notify();
  }

  async start(c, cx) {
    let giga = null;
    try { giga = (await knownAgents({ on: null })).find((a) => a.installed && isGigacode(a)); } catch {}
    if (!giga) return notify({ title: "GigaCode isn't installed here", level: "error" });
    const space = spaces().find((s) => s.active);
    run("tab.new", { space: space?.id, folder: this.folder, name: `#${c.n} ${c.title}`.slice(0, 40), argv: ["env", `FINCH_TASK=${c.id}`, ...giga.run], task: prompt(c) });
    this.patch(c.id, { status: "work", terminal: null, started: Date.now(), evidence: "", note: "" });
    cx.notify();
  }

  async set(c, status, cx) {
    this.patch(c.id, { status });
    cx.notify();
  }

  async sendBack(c, cx) {
    const text = this.remark.value().trim();
    if (!text || !c.terminal) return;
    await hc(["label", c.terminal, "finch.task.state=", "finch.task.evidence=", "finch.task.note="]).catch(() => null);
    const r = await hc(["send", c.terminal, `Доска Finch: задача #${c.n} возвращена с замечанием:\n${text}\nИсправь и снова сообщи доске (finch.task.state=done).`]).catch(() => null);
    if (r?.code !== 0) return notify({ title: "Couldn't send: the session is closed or waits for an answer", level: "error" });
    this.remark.set_value("");
    this.backing = null;
    this.patch(c.id, { status: "work", evidence: "", returned: (c.returned ?? 0) + 1 });
    cx.notify();
  }

  async remove(c, cx) {
    this.cards = this.cards.filter((x) => x.id !== c.id);
    cx.notify();
  }

  card(t, c) {
    const col = this.column(c);
    const live = this.term(c);
    const link = (id, label, act) => div().id(`${id}-${c.id}`).text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(act).child(label);
    const button = (id, label, act, strong) => div().id(`${id}-${c.id}`).px(9).py(3).rounded(5).text_size(11.5).cursor_pointer().flex_none()
      .when(strong, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(!strong, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_click(act).child(label);
    return v_flex().id(`card-${c.id}`).gap(5).p(9).rounded(7).border_1().bg(t.background)
      .border_color(col === "needs" ? t.blocked : t.border)
      .child(h_flex().gap(6).items_center()
        .child(div().text_size(11).text_color(t.dim).child(`#${c.n}`))
        .when(Boolean(c.terminal), (el) => el.child(div().text_size(11).text_color(t.dim).child(live ? `session ${c.terminal}` : "session closed")))
        .child(div().flex_1())
        .child(link("card-x", "✕", (_e, cx) => this.remove(c, cx))))
      .child(div().text_size(13).text_color(t.foreground).line_height("18px").child(c.title))
      .when(Boolean(c.body) && col === "queue", (el) => el.child(div().text_size(11.5).text_color(t.muted).line_height("16px").child(c.body.length > 160 ? `${c.body.slice(0, 160)}…` : c.body)))
      .when(col === "work", (el) => el.child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
        .child(div().size(7).rounded(4).bg(t.working)).child(`working · ${ago(c.started ?? c.updated)}`)))
      .when(col === "needs", (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(c.note || "The agent asks you something")))
      .when(col === "review", (el) => el
        .child(div().text_size(11.5).text_color(t.done).child(c.evidence ? `Evidence: ${c.evidence}` : "Marked done (no evidence given)"))
        .when(this.backing === c.id, (el) => el.child(div().h(26).px(7).flex().items_center().rounded(5).border_1().border_color(t.input).child(Input.new(this.remark).flex_1().text_size(11.5)))))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .when(col === "queue", (el) => el.child(button("card-start", "Start ▸", (_e, cx) => this.start(c, cx), true)))
        .when(col === "review", (el) => el.child(button("card-ok", "Accept", (_e, cx) => this.set(c, "done", cx), true)).child(this.backing === c.id
          ? button("card-back", "Send to the agent", (_e, cx) => this.sendBack(c, cx))
          : button("card-back", "Send back", (_e, cx) => { this.backing = c.id; this.remark.set_value(""); cx.notify(); })))
        .when(Boolean(live), (el) => el.child(link("card-open", "Open session", () => run("agent.focus", { terminal: c.terminal }))))
        .when(col === "done" || (col === "work" && !live), (el) => el.child(link("card-requeue", "Back to queue", (_e, cx) => this.set(c, "queue", cx)))));
  }

  render() {
    if (this.runner) return div();
    const t = theme();
    if (!this.folder) return v_flex().size_full().bg(t.surface).p(20).child(div().text_color(t.dim).child("Open a project on this computer to see its tasks."));
    const by = Object.fromEntries(COLUMNS.map(([id]) => [id, []]));
    for (const c of this.cards) by[this.column(c)]?.push(c);
    const form = this.adding ? v_flex().gap(6).p(9).rounded(7).border_1().border_color(t.input).bg(t.background)
      .child(div().h(28).px(7).flex().items_center().rounded(5).border_1().border_color(t.input).child(Input.new(this.title).flex_1().text_size(12.5)))
      .child(div().rounded(5).border_1().border_color(t.input).p(5).child(Textarea.new(this.body).h(90)))
      .child(h_flex().gap(6)
        .child(div().id("board-add-ok").px(9).py(3).rounded(5).bg(t.solid).text_color(t.solid_foreground).text_size(11.5).font_semibold().cursor_pointer().on_click((_e, cx) => this.add(cx)).child("Add"))
        .child(div().id("board-add-cancel").px(9).py(3).text_size(11.5).text_color(t.muted).cursor_pointer().on_click((_e, cx) => { this.adding = false; cx.notify(); }).child("Cancel"))) : null;
    return v_flex().id("board").size_full().bg(t.surface).text_color(t.foreground)
      .child(h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Tasks"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.folder))
        .child(div().id("board-new").px(9).py(3).rounded(5).border_1().border_color(t.border).text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.adding = true; cx.notify(); }).child("＋ Task")))
      .child(h_flex().id("board-cols").flex_1().min_h(0).gap(10).p(12).items_start().overflow_x_scroll()
        .children(COLUMNS.map(([id, label]) => v_flex().id(`col-${id}`).w(250).flex_none().max_h_full().gap(8).p(8).rounded(8).bg(t.chrome).border_1().border_color(t.border)
          .child(h_flex().gap(6).items_center()
            .when(id === "needs", (el) => el.child(div().size(7).bg(t.blocked)))
            .when(id === "review", (el) => el.child(div().size(7).rounded(4).bg(t.done)))
            .child(div().text_size(12.5).font_semibold().child(label))
            .child(div().text_size(12).text_color(t.dim).child(String(by[id].length))))
          .when(id === "queue" && Boolean(form), (el) => el.child(form))
          .child(v_flex().id(`col-list-${id}`).gap(8).overflow_y_scrollbar().children(by[id].map((c) => this.card(t, c)))))));
  }
}
