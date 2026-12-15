import { View, div, svg } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, props, recoverySnapshot, run, searchSessions, spaces, terminals, theme, tr } from "finch";

const status = {restored: "Restored", unverified: "Different or unconfirmed session", shell: "Shell only", missing: "Tab missing"};
const stamp = (ms) => {
  const d = new Date(ms);
  const n = (v) => String(v).padStart(2, "0");
  return [n(d.getDate()), n(d.getMonth() + 1), d.getFullYear()].join(".") + "  " + n(d.getHours()) + ":" + n(d.getMinutes());
};
const button = (t, id, label, click, primary = false) => div().id(id).px(11).py(6).rounded(6).text_size(12).flex_none()
  .cursor_pointer().on_click(click).font_medium()
  .when(primary, el => el.bg(t.solid).text_color(t.solid_foreground))
  .when(!primary, el => el.bg(t.raised).text_color(t.foreground).hover(h => h.bg(t.hover))).child(label);

export default class SessionCenter extends View {
  init(_, cx) {
    const p = props() ?? {};
    this.history = Boolean(p.history);
    this.folder = p.folder || spaces().find(s => s.active && !s.machine)?.folder || "";
    this.all = !this.folder;
    this.input = InputState.new({value: p.query || "", placeholder: tr("Find a phrase, error or code…")});
    this.input.on("submit", (_, cx) => this.search(cx));
    this.input.on("change", (_, cx) => {
      const seq = ++this.seq;
      cx.timer.after(350, cx => { if (seq === this.seq) this.search(cx); });
    });
    this.seq = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.items = [];
    if (this.history) this.showHistory(cx);
  }

  close() { closeOverlay(props().overlay); }

  showHistory(cx, folder) {
    if (folder) { this.folder = folder; this.all = false; this.input.set_value(""); }
    this.history = true;
    this.confirm = false;
    this.search(cx);
    cx.timer.after(50, () => this.input.focus());
  }

  search(cx) {
    const seq = ++this.seq;
    this.busy = true;
    this.error = false;
    this.expanded = null;
    cx.notify();
    const folder = this.all ? "" : this.folder;
    const query = this.input.value().trim();
    cx.spawn(async cx => {
      try {
        const result = await searchSessions(folder, query);
        if (seq !== this.seq) return;
        this.items = result.items;
        this.more = result.more;
        this.skipped = result.skipped;
      } catch {
        if (seq !== this.seq) return;
        this.error = true;
        this.items = [];
      }
      this.busy = false;
      cx.notify();
    });
  }

  open(s) {
    this.close();
    if (s.active) return run("pane.focus", {terminal:s.active});
    const args = {folder:s.folder, id:s.id, agent:s.agent};
    if (s.space) args.space = s.space;
    run("session.resume", args);
  }

  recoveryRow(t, s, i) {
    const color = s.active ? t.done : t.blocked;
    return h_flex().id("saved-" + i).items_center().gap(12).px(10).py(12).flex_none().border_b(1).border_color(t.border)
      .child(div().size(7).rounded(4).bg(color))
      .child(v_flex().flex_1().min_w(0).gap(4)
        .child(h_flex().items_center().gap(8).child(div().truncate().font_semibold().child(s.label))
          .child(div().text_size(11.5).text_color(color).child(status[s.state])))
        .child(div().truncate().text_size(11.5).text_color(t.muted).child(s.folder))
        .child(div().truncate().text_size(11).text_color(t.dim).child(s.agent + " · " + (s.id || tr("No confirmed ID")))))
      .when(!s.active, el => el.child(button(t, "choose-" + i, "Choose conversation", (_,cx) => this.showHistory(cx, s.folder))))
      .when(Boolean(s.active || s.id), el => el.child(button(t, "open-" + i, s.active ? "Show tab" : "Resume", () => this.open(s), !s.active)));
  }

  historyRow(t, s, i) {
    const expanded = this.expanded === i;
    const live = terminals().find(r => !r.address.includes("/") && r.foreground?.session_id === s.id && r.foreground.cwd === s.folder);
    return v_flex().id("hit-" + i).px(10).py(11).gap(6).flex_none().border_b(1).border_color(t.border)
      .child(h_flex().gap(9).items_center()
        .child(div().text_size(11.5).text_color(s.user ? t.muted : t.done).font_semibold().child(s.user ? "You" : "Agent"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).text_size(11.5).child([s.folder, s.branch, s.agent].filter(Boolean).join("  ·  ")))
        .child(div().text_size(11).text_color(t.muted).child(stamp(s.modified)))
        .when(Boolean(s.folder), el => el.child(button(t, "resume-" + i, live ? "Show tab" : "Resume", () => this.open({...s, active:live?.address})))))
      .child(div().id("fragment-" + i).cursor_pointer().on_click((_,cx) => {this.expanded = expanded ? null : i; cx.notify();})
        .when(!expanded, el => el.truncate()).child(expanded ? s.snippet : s.snippet.replace(/\s+/g," ")))
      .when(expanded, el => el.child(div().text_size(11).text_color(t.dim).child(s.id)));
  }

  render() {
    const t = theme();
    const snapshot = recoverySnapshot() || {};
    const rows = snapshot.sessions || [];
    const count = rows.filter(s => s.active).length;
    const nothing = (label) => div().py(30).text_size(13).text_color(t.muted).child(label);
    return v_flex().id("sessions").size_full().track_focus(this.handle).p(18).gap(14).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e,cx) => { if (e.key === "escape") {this.close(); cx.stop_propagation();} })
      .child(h_flex().gap(7).items_center()
        .child(button(t, "recovery", "Session recovery", (_,cx) => {this.history=false; cx.notify();}, !this.history))
        .child(button(t, "history", "Search conversations", (_,cx) => this.showHistory(cx), this.history))
        .child(div().flex_1()).child(button(t, "close", "✕", () => this.close())))
      .when(!this.history, el => el
        .child(h_flex().gap(10).items_center()
          .child(v_flex().gap(5).flex_1().min_w(0)
            .child(div().text_size(17).font_semibold().child(tr("Previous window") + (snapshot.at ? "  ·  " + stamp(snapshot.at) : "")))
            .child(div().text_color(t.muted).text_size(12).child(snapshot.at ? [snapshot.layout, tr("Restored") + " " + count + " / " + rows.length].join("  ·  ") : "A snapshot will appear after you reopen Finch.")))
          .when(Boolean(snapshot.projects), el => el.child(button(t, "layout", this.confirm ? "Confirm restore" : "Restore layout", (_,cx) => {
            if (!this.confirm) { this.confirm=true; cx.notify(); return; }
            this.close(); run("session.restore");
          }, this.confirm))))
        .when(this.confirm, el => el.child(div().text_color(t.muted).child("Reopen missing tabs and splits. Keep newer tabs. Skip conflicts.")))
        .child(v_flex().id("rows").flex_1().min_h(0).overflow_y_scrollbar()
          .when(!rows.length, el => el.child(nothing("No agent sessions in the previous window.")))
          .children(rows.map((s,i) => this.recoveryRow(t,s,i)))))
      .when(this.history, el => el
        .child(h_flex().gap(9).items_center()
          .child(h_flex().px(10).h(36).gap(9).flex_1().min_w(0).rounded(7).bg(t.background).border_1().border_color(t.input).items_center()
            .child(svg("frame/welcome/messages.svg").size(15).text_color(t.muted))
            .child(Input.new(this.input).h_full().flex_1().min_w(0)))
          .when(Boolean(this.folder), el => el.child(button(t,"scope",this.all ? "All projects" : "This project",(_,cx) => {this.all=!this.all;this.search(cx);}))))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(this.busy ? tr("Searching…") :
          [this.all ? tr("All projects") : this.folder, tr("Conversations") + " " + this.items.length + (this.more ? "+" : ""), this.skipped ? tr("Unreadable logs") + " " + this.skipped : ""].filter(Boolean).join("  ·  ")))
        .child(v_flex().id("results").flex_1().min_h(0).overflow_y_scrollbar()
          .when(!this.busy && !this.items.length, el => el.child(nothing(this.error ? "Could not read conversation history." : "No conversations found.")))
          .children(this.busy ? [] : this.items.map((s,i) => this.historyRow(t,s,i))))
        .child(div().text_size(11.5).text_color(t.dim).child("Local history only. Click a match to see more text.")));
  }
}
