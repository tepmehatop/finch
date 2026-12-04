// Finch: the feed of a GigaCode CLI session: what the person asked and what the AI
// answered at the end of each turn, with times; not the work in between (tools,
// thinking, "reading file…") and, unless asked, not steering ("да", "продолжай").
//
// It opens over the window when wanted (the "Feed" button on an agent's pane, the
// palette) and closes again. Nothing is lost while it is closed: it reads GigaCode's
// own session log, which keeps everything said even after the context was compressed
// or GigaCode restarted (src/gigacode.rs). Pins (★) are kept per session.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, focused, gigacodeLogById, gigacodeLogOf, gigacodeSession, gigacodeSessions, hc, notify, props, terminals, theme, window } from "finch";

const PINS = "pins"; // localStorage: session id → pinned entry keys
const CUT = 700; // characters shown before "Show all"
const FILTERS = [["key", "Key"], ["mine", "Mine"], ["ai", "AI"], ["peers", "Between sessions"], ["pinned", "★"]];

const isGigacode = (t) => {
  const keys = [t?.program?.key, t?.report?.app, t?.foreground?.name, ...(t?.foreground?.argv ?? []).map((a) => a.split("/").pop())];
  return keys.some((k) => typeof k === "string" && (k.startsWith("gigacode") || k === "gcli"));
};
const argAfter = (argv, ...flags) => {
  for (let i = 0; i < (argv?.length ?? 0) - 1; i++) if (flags.includes(argv[i])) return argv[i + 1];
  return null;
};
const clock = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getDate()}.${String(d.getMonth() + 1).padStart(2, "0")} ${hm}`;
};
const keyOf = (e) => `${e.who}|${e.at}`;

export default class Feed extends View {
  init(_props, cx) {
    this.address = props()?.terminal ?? focused()?.agent ?? focused()?.terminal ?? null;
    this.filter = "key";
    this.shortToo = false;
    this.open = new Set();
    this.data = null;
    this.path = null;
    this.choosing = false;
    this.pins = this.loadPins();
    cx.spawn(async (cx) => { await this.find(cx); await this.read(cx); });
    // New lines while it is open: each read takes only what was written since the last.
    cx.timer.every(2000, (cx) => {
      if (window()?.visible === false || !this.path) return;
      cx.spawn(async (cx) => this.read(cx));
    });
  }

  term() {
    return terminals().find((t) => t.address === this.address) ?? null;
  }

  // The session this terminal's GigaCode writes now (it changes after /clear), else the
  // one it was started with, else the folder's newest.
  async find(cx) {
    const t = this.term();
    this.cwd = t?.foreground?.cwd || t?.cwd || null;
    if (!t || !isGigacode(t)) { this.note = this.address ? "not-gigacode" : "no-agent"; cx.notify(); return; }
    let path = t.foreground?.pid ? gigacodeLogOf(t.foreground.pid) : null;
    const id = argAfter(t.argv, "--resume", "--session-id", "-r") ?? argAfter(t.foreground?.argv, "--resume", "--session-id", "-r");
    if (!path && id) path = gigacodeLogById(id);
    if (!path && this.cwd) path = (await gigacodeSessions(this.cwd, 1).catch(() => []))[0]?.path ?? null;
    if (path !== this.path) { this.path = path; this.data = null; }
    this.note = path ? null : "no-log";
    cx.notify();
  }

  async read(cx) {
    if (!this.path) return;
    try {
      const d = await gigacodeSession(this.path);
      const grew = !this.data || d.size !== this.data.size;
      this.data = d;
      if (grew) cx.notify();
    } catch (e) { this.note = String(e); cx.notify(); }
    // /clear starts a new session in the same process: follow it.
    const t = this.term();
    const now = t?.foreground?.pid ? gigacodeLogOf(t.foreground.pid) : null;
    if (now && now !== this.path && !this.chosen) { this.path = now; this.data = null; cx.notify(); }
  }

  loadPins() {
    try { return JSON.parse(localStorage.getItem(PINS) ?? "{}") ?? {}; } catch { return {}; }
  }
  pinned(e) {
    return (this.pins[this.data?.id] ?? []).includes(keyOf(e));
  }
  togglePin(e) {
    const id = this.data?.id;
    if (!id) return;
    const list = new Set(this.pins[id] ?? []);
    list.has(keyOf(e)) ? list.delete(keyOf(e)) : list.add(keyOf(e));
    this.pins = { ...this.pins, [id]: [...list] };
    try { localStorage.setItem(PINS, JSON.stringify(this.pins)); } catch {}
  }

  shown() {
    const feed = this.data?.feed ?? [];
    return feed.filter((e) => {
      if (this.filter === "pinned") return this.pinned(e);
      if (e.short && !this.shortToo) return false;
      if (this.filter === "mine") return e.who === "user";
      if (this.filter === "ai") return e.who === "ai";
      if (this.filter === "peers") return e.who === "peer" || e.who === "sent";
      return true;
    });
  }

  // The feed as text: what Copy all puts on the clipboard.
  asText(list) {
    return list.map((e) => e.who === "mark" ? `— ${clock(e.at)} · ${e.text} —` : `[${clock(e.at)}] ${e.who === "user" ? "You" : e.who === "peer" ? `From ${e.peer}` : e.who === "sent" ? `To ${e.peer}` : "AI"}:\n${e.text}`).join("\n\n");
  }

  remind(e, cx) {
    if (!this.address) return;
    hc(["send", this.address, `Напоминаю исходную задачу:\n${e.text}`]).then(
      (r) => notify({ title: r?.code === 0 ? "Sent to the agent" : "Couldn't send: the agent may be busy or waiting for an answer", level: r?.code === 0 ? "info" : "error" }),
      () => notify({ title: "Couldn't send", level: "error" }),
    );
    cx.notify();
  }

  entry(t, e, i) {
    if (e.who === "mark") {
      return h_flex().id(`feed-${i}`).gap(8).items_center().py(2)
        .child(div().flex_1().h(1).bg(t.border))
        .child(div().text_size(11).text_color(t.dim).child(`${clock(e.at)} · ${e.text === "context compressed" ? "Context compressed" : e.text}`))
        .child(div().flex_1().h(1).bg(t.border));
    }
    const mine = e.who === "user";
    // Finch: messages between sessions (hc send), from another or sent to another.
    const between = e.who === "peer" || e.who === "sent";
    const long = e.text.length > CUT;
    const full = this.open.has(keyOf(e)) || !long;
    const pin = this.pinned(e);
    const link = (id, label, act) => div().id(id).text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(act).child(label);
    return v_flex().id(`feed-${i}`).gap(4).px(10).py(8).rounded(7).border_1().border_color(pin ? t.accent : t.border).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(11.5).font_semibold().text_color(mine ? t.ansi4 : between ? t.ansi5 : t.done)
          .child(e.who === "peer" ? "From another session" : e.who === "sent" ? "Sent to another session" : mine ? "You" : "AI"))
        .when(between, (el) => el.child(div().text_size(11.5).font_family("JetBrains Mono").text_color(t.ansi5).child(e.peer ?? "")))
        .child(div().text_size(11.5).text_color(t.dim).child(clock(e.at)))
        .when(e.short, (el) => el.child(div().text_size(11).text_color(t.dim).child("short")))
        .child(div().flex_1())
        .child(div().id(`feed-pin-${i}`).text_size(13).text_color(pin ? t.accent : t.dim).cursor_pointer().on_click((_e, cx) => { this.togglePin(e); cx.notify(); }).child(pin ? "★" : "☆")))
      .child(div().text_size(13).line_height("19px").text_color(t.foreground).whitespace_normal().child(full ? e.text : `${e.text.slice(0, CUT)}…`))
      .child(h_flex().gap(14)
        .child(link(`feed-copy-${i}`, "Copy", (_e, cx) => { cx.write_to_clipboard(e.text); notify({ title: "Copied", level: "info", timeout: 1500 }); }))
        .when(long, (el) => el.child(link(`feed-more-${i}`, full ? "Show less" : "Show all", (_e, cx) => { full ? this.open.delete(keyOf(e)) : this.open.add(keyOf(e)); cx.notify(); })))
        .when(mine && Boolean(this.address), (el) => el.child(link(`feed-remind-${i}`, "Remind the agent", (_e, cx) => this.remind(e, cx)))));
  }

  // Another session of this folder (one before /clear, an older one): read it here.
  async choose(cx) {
    this.choosing = !this.choosing;
    if (this.choosing && this.cwd) this.others = await gigacodeSessions(this.cwd, 30).catch(() => []);
    cx.notify();
  }

  render() {
    const t = theme();
    const list = this.shown();
    const hidden = (this.data?.feed ?? []).filter((e) => e.short).length;
    const chip = ([id, label]) => div().id(`feed-f-${id}`).px(9).h(22).flex().items_center().rounded(11).text_size(11.5).cursor_pointer()
      .when(this.filter === id, (el) => el.bg(t.foreground).text_color(t.background))
      .when(this.filter !== id, (el) => el.border_1().border_color(t.border).text_color(t.muted).hover((s) => s.text_color(t.foreground)))
      .on_click((_e, cx) => { this.filter = id; cx.notify(); })
      .child(label);
    const head = v_flex().flex_none().gap(8).px(12).pt(10).pb(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().font_semibold().text_color(t.foreground).child("Feed"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.data?.feed?.find((e) => e.who === "user" && !e.short)?.text ?? ""))
        .child(div().id("feed-other").text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.choose(cx)).child("Sessions"))
        .child(div().id("feed-copy-all").text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { cx.write_to_clipboard(this.asText(list)); notify({ title: "Copied", level: "info", timeout: 1500 }); }).child("Copy all"))
        .child(div().id("feed-close").px(4).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(() => closeOverlay(props().overlay)).child("✕")))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .children(FILTERS.map(chip))
        .child(div().flex_1())
        .when(hidden > 0, (el) => el.child(div().id("feed-short").text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.shortToo = !this.shortToo; cx.notify(); })
          .child(this.shortToo ? "Hide short replies" : `Short replies hidden: ${hidden}`))));
    const others = this.choosing ? v_flex().flex_none().max_h(220).id("feed-sessions").overflow_y_scrollbar().border_b(1).border_color(t.border).p(4)
      .children((this.others ?? []).map((s, i) => h_flex().id(`feed-s-${i}`).px(8).py(5).gap(8).rounded(5).cursor_pointer().hover((h) => h.bg(t.hover))
        .when(s.path === this.path, (el) => el.bg(t.selected))
        .on_click((_e, cx) => { this.path = s.path; this.chosen = true; this.data = null; this.choosing = false; cx.spawn(async (cx) => this.read(cx)); cx.notify(); })
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(s.first))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(new Date(s.modified).toISOString()))))) : null;
    const empty = (text) => div().p(16).text_size(12.5).text_color(t.dim).child(text);
    const body = this.note === "not-gigacode" ? empty("The feed is for GigaCode CLI sessions. This terminal doesn't run GigaCode.")
      : this.note === "no-agent" ? empty("Open the feed from a GigaCode agent's pane.")
      : this.note === "no-log" ? empty("No session log yet: it appears with the first message to GigaCode.")
      : this.note ? empty(this.note)
      : !this.data ? empty("Reading the session…")
      : list.length === 0 ? empty(this.filter === "pinned" ? "Nothing pinned yet: ☆ on a message keeps it here." : "Nothing here yet.")
      : v_flex().id("feed-list").flex_1().min_h(0).overflow_y_scrollbar().p(10).gap(8).children(list.map((e, i) => this.entry(t, e, i)));
    return v_flex().size_full().bg(t.popover).text_color(t.foreground).child(head).when(Boolean(others), (el) => el.child(others)).child(body);
  }
}
