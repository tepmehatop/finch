// Finch: tokens of the focused GigaCode CLI session, a side panel like Git graph or Skills
// (the tab bar's More). How long the session has run, tokens by model (sent, received,
// thinking, from cache), how full the context was at the last request, and the same
// totals for the project's other sessions. Read from GigaCode's own session logs
// (src/gigacode.rs); nothing is sent anywhere.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, finch, focused, gigacodeLogById, gigacodeLogOf, gigacodeSession, gigacodeSessions, terminals, theme, window } from "finch";

const ru = () => finch()?.language === "ru";
const isGigacode = (t) => {
  const keys = [t?.program?.key, t?.report?.app, t?.foreground?.name, ...(t?.foreground?.argv ?? []).map((a) => a.split("/").pop())];
  return keys.some((k) => typeof k === "string" && (k.startsWith("gigacode") || k === "gcli"));
};
const argAfter = (argv, ...flags) => {
  for (let i = 0; i < (argv?.length ?? 0) - 1; i++) if (flags.includes(argv[i])) return argv[i + 1];
  return null;
};
function num(n) {
  if (!n) return "0";
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}${ru() ? " тыс." : "K"}`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}${ru() ? " млн" : "M"}`;
}
function span(ms) {
  if (!(ms > 0)) return "—";
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60);
  return ru() ? (h ? `${h} ч ${m % 60} мин` : `${m} мин`) : (h ? `${h} h ${m % 60} min` : `${m} min`);
}
const when = (ms) => {
  const d = new Date(ms);
  return `${d.getDate()}.${String(d.getMonth() + 1).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export default class Usage extends View {
  init(_props, cx) {
    this.address = null;
    this.path = null;
    this.data = null;
    this.history = null;
    cx.timer.every(3000, (cx) => {
      if (window()?.visible === false) return;
      cx.spawn(async (cx) => this.refresh(cx));
    });
    cx.spawn(async (cx) => this.refresh(cx));
  }

  // The agent to show: the focused one if it runs GigaCode, else the last one shown.
  target() {
    const f = focused();
    const t = terminals().find((x) => x.address === (f?.agent ?? f?.terminal));
    if (t && isGigacode(t)) return t;
    return terminals().find((x) => x.address === this.address) ?? terminals().find((x) => isGigacode(x) && agents().some((a) => a.address === x.address)) ?? null;
  }

  async refresh(cx) {
    const t = this.target();
    if (!t) { if (this.address) { this.address = null; this.path = null; this.data = null; cx.notify(); } return; }
    if (t.address !== this.address) { this.address = t.address; this.history = null; }
    let path = t.foreground?.pid ? gigacodeLogOf(t.foreground.pid) : null;
    const id = argAfter(t.argv, "--resume", "--session-id", "-r") ?? argAfter(t.foreground?.argv, "--resume", "--session-id", "-r");
    if (!path && id) path = gigacodeLogById(id);
    const cwd = t.foreground?.cwd || t.cwd;
    if (!path && cwd) path = (await gigacodeSessions(cwd, 1).catch(() => []))[0]?.path ?? null;
    this.path = path;
    this.cwd = cwd;
    this.data = path ? await gigacodeSession(path).catch(() => null) : null;
    if (this.history === null && cwd) cx.spawn(async (cx) => this.readHistory(cwd, cx));
    cx.notify();
  }

  // The project's recent sessions with their totals (each log read once, then from where it stopped).
  async readHistory(cwd, cx) {
    this.history = [];
    const list = await gigacodeSessions(cwd, 12).catch(() => []);
    for (const s of list) {
      const d = await gigacodeSession(s.path).catch(() => null);
      if (!d) continue;
      this.history.push({ ...s, usage: d.usage });
      cx.notify();
    }
  }

  kpi(t, value, label) {
    return v_flex().flex_1().min_w(110).px(10).py(8).rounded(7).border_1().border_color(t.border)
      .child(div().text_size(16).font_semibold().text_color(t.foreground).whitespace_nowrap().child(value))
      .child(div().text_size(11).text_color(t.dim).child(label));
  }

  render() {
    const t = theme();
    const u = this.data?.usage;
    const empty = (text) => v_flex().size_full().bg(t.surface).p(16).child(div().text_size(12.5).text_color(t.dim).child(text));
    if (!this.address) return empty("Focus a GigaCode agent to see its session's tokens.");
    if (!this.path) return empty("No session log yet: it appears with the first message to GigaCode.");
    if (!u) return empty("Reading the session…");
    const started = Date.parse(u.started ?? ""), last = Date.parse(u.last ?? "");
    const working = agents().find((a) => a.address === this.address)?.status === "working";
    const ran = (working ? Date.now() : last) - started;
    const cachedShare = u.input ? Math.round((u.cached / u.input) * 100) : 0;
    const first = this.data.feed.find((e) => e.who === "user" && !e.short)?.text ?? "";
    const models = Object.entries(u.models ?? {}).sort((a, b) => b[1].input - a[1].input);
    const cell = (text, right = true) => div().flex_1().min_w(0).truncate().text_size(11.5).when(right, (el) => el.text_right()).child(text);
    const row = (id, cells, head = false) => h_flex().id(id).gap(6).py(5).border_b(1).border_color(t.border).text_color(head ? t.dim : t.foreground).children(cells);
    return v_flex().id("usage").size_full().bg(t.surface).overflow_y_scrollbar().p(12).gap(12).text_size(12.5)
      .child(v_flex().gap(2)
        .child(div().font_semibold().text_color(t.foreground).child("Session tokens"))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(first)))
      .child(h_flex().gap(8).flex_wrap()
        .child(this.kpi(t, span(ran), working ? "running" : "ran"))
        .child(this.kpi(t, num(u.input + u.output), "tokens in all"))
        .child(this.kpi(t, String(u.requests), "requests to the model"))
        .child(this.kpi(t, `${cachedShare}%`, "of sent tokens from cache")))
      .child(v_flex().gap(4)
        .child(div().text_size(11.5).text_color(t.dim).child("Context at the last request"))
        .child(div().text_size(14).text_color(t.foreground).child(num(u.context))))
      .child(v_flex()
        .child(row("usage-mh", [cell("Model", false), cell("Requests"), cell("Sent"), cell("Received"), cell("Thinking"), cell("From cache")], true))
        .children(models.map(([name, m], i) => row(`usage-m-${i}`, [cell(name, false), cell(String(m.requests)), cell(num(m.input)), cell(num(m.output)), cell(num(m.thoughts)), cell(num(m.cached))]))))
      .child(v_flex().gap(2)
        .child(div().pt(4).font_semibold().text_color(t.foreground).child("This project's sessions"))
        .child(row("usage-hh", [cell("Started with", false), cell("Last"), cell("Ran"), cell("Tokens")], true))
        .children((this.history ?? []).map((s, i) => {
          const hu = s.usage, hr = Date.parse(hu.last ?? "") - Date.parse(hu.started ?? "");
          return row(`usage-h-${i}`, [cell(s.first, false), cell(when(s.modified)), cell(span(hr)), cell(num(hu.input + hu.output))]);
        }))
        .when(this.history === null || this.history.length === 0, (el) => el.child(div().py(6).text_size(11.5).text_color(t.dim).child(this.history === null ? "Reading…" : "No other sessions."))))
      .child(div().text_size(11).text_color(t.dim).child("Sent tokens add every request's full prompt, as the model is billed. From GigaCode's session log on this computer."));
  }
}
