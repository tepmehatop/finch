// Finch: the notification list. Every time an agent needed you or finished while you
// weren't looking, Finch adds a line (shared "finch.inbox", newest first, at most 50,
// written by the app: window.rs `alert`). Click a line to go to that agent. A line is
// new until you open it here, or until the agent no longer waits (you answered it
// elsewhere). The status bars show a bell with the count of new lines and open this.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, closeOverlay, props, run, setShared, shared, theme } from "finch";

const BELL = "mods/inbox/bell.svg";

// Still news: not opened here, and its agent still waits in the same way.
export function isNew(entry, list = agents()) {
  return !entry.read && list.some((a) => a.address === entry.terminal && a.status === entry.kind);
}

function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export default class Inbox extends View {
  init(_props, cx) {
    // "3m ago" moves on while the list is open.
    cx.timer.every(30000, (cx) => cx.notify());
  }

  entries() {
    const list = shared("finch.inbox");
    return Array.isArray(list) ? list : [];
  }

  mark(change) {
    setShared("finch.inbox", this.entries().map((e) => (change(e) ? { ...e, read: true } : e)));
  }

  open(e) {
    this.mark((x) => x.id === e.id);
    run("agent.focus", { terminal: e.terminal });
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  row(t, e, live) {
    const fresh = isNew(e, live);
    const gone = !live.some((a) => a.address === e.terminal);
    return h_flex()
      .id(`inbox-${e.id}`)
      .w_full()
      .px(10)
      .py(7)
      .gap(10)
      .rounded(7)
      .items_center()
      .when(!gone, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => this.open(e)))
      .child(div().size(8).flex_none().rounded(4).bg(fresh ? t[e.kind] : t.dim)
        .when(fresh && e.kind === "blocked", (d) => d.loop("opacity", { from: 0.35, to: 1, period: 900 })))
      .child(v_flex().flex_1().min_w(0)
        .child(h_flex().gap(6).min_w(0)
          .child(div().truncate().text_color(fresh ? t.foreground : t.muted).when(fresh, (d) => d.font_semibold()).child(e.name ?? "An agent"))
          .child(div().flex_none().text_color(fresh ? t[e.kind] : t.dim).child(e.kind === "blocked" ? "needs you" : "finished")))
        .when(Boolean(e.place), (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(e.place)))
        .when(gone, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("This agent has ended"))))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(ago(e.at ?? 0)));
  }

  render() {
    const t = theme();
    const list = this.entries();
    const live = agents();
    const count = list.filter((e) => isNew(e, live)).length;
    const button = (id, label, action) => div().id(id).px(8).py(3).rounded(6).text_size(12).text_color(t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    return v_flex().size_full().bg(t.popover).text_size(13)
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg(BELL).size(15).text_color(t.muted))
        .child(div().font_semibold().text_color(t.foreground).child("Notifications"))
        .when(count > 0, (el) => el.child(div().px(6).rounded(8).bg(t.accent).text_size(11).text_color(t.accent_foreground).child(String(count))))
        .child(div().flex_1())
        .when(count > 0, (el) => el.child(button("inbox-read", "Mark all read", () => this.mark(() => true))))
        .when(list.length > 0, (el) => el.child(button("inbox-clear", "Clear", () => setShared("finch.inbox", [])))))
      .child(v_flex().id("inbox-list").flex_1().min_h(0).p(4).overflow_y_scrollbar()
        .when(list.length === 0, (el) => el.child(v_flex().p(16).gap(6)
          .child(div().text_color(t.muted).child("No notifications yet."))
          .child(div().text_size(12).text_color(t.dim).child("When an agent needs you or finishes while you're looking elsewhere, it shows up here. Settings › Alerts chooses how else Finch tells you."))))
        .children(list.map((e) => this.row(t, e, live))));
  }
}
