// Finch: a screenshot for an agent, when it's needed: More ▾ › Screenshot to agent (or the
// palette). Paste one or more images (⌘V / Ctrl+V, or the button, or drop files), add a
// word if you like, send. Each image is kept in the session's project, in .finch/shots/
// (ignored by git), and the agent gets it as "@.finch/shots/shot-….png" (default), which GigaCode
// attaches as an image for models that see images; or as its path, which a model without images
// opens with its own tool. The choice is remembered.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { agents, closeOverlay, hc, keepScreenshot, notify, props, setShared, shared, terminals, theme } from "finch";

const MODE = "finch.shot.mode"; // "attach" (default) or "path"

export default class Shot extends View {
  init(_props, cx) {
    const list = agents();
    const wanted = props()?.terminal;
    this.target = list.find((a) => a.address === wanted)?.address ?? list.find((a) => a.focused)?.address ?? list[0]?.address ?? null;
    this.shots = []; // { path, preview, rel }
    this.error = "";
    this.sending = false;
    this.comment = TextareaState.new({ placeholder: "What to look at (optional)", rows: 3 });
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  folder() {
    const t = terminals().find((x) => x.address === this.target);
    return t?.foreground?.cwd || t?.cwd || null;
  }

  add(file, cx) {
    const folder = this.folder();
    if (!folder) { this.error = "Choose a session first."; cx.notify(); return; }
    const r = keepScreenshot(folder, file);
    if (r === null) this.error = "The clipboard has no image. Take a screenshot to the clipboard (⌘⇧⌃4 on macOS, Print Screen or your screenshot tool on Linux) and paste again.";
    else if (r.error) this.error = r.error;
    else {
      this.error = "";
      const rel = r.path.startsWith(`${folder}/`) ? r.path.slice(folder.length + 1) : r.path;
      this.shots.push({ ...r, rel });
    }
    cx.notify();
  }

  send(cx) {
    if (!this.target || !this.shots.length || this.sending) return;
    const words = this.comment.value().trim() || "Посмотри скриншот.";
    // "attach" (default): "@path", which GigaCode inlines as an image for models that see them.
    // "path": the file's path, for the agent to open with its own tool; any model gets that far.
    const attach = shared(MODE) !== "path";
    const message = attach
      ? `${words}\n${this.shots.map((s) => `@${s.rel}`).join(" ")}`
      : `${words}\nСкриншот${this.shots.length > 1 ? "ы" : ""}: ${this.shots.map((s) => s.path).join(" ")}`;
    this.sending = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["send", this.target, message]).catch((e) => ({ code: 1, stderr: String(e) }));
      this.sending = false;
      if (r?.code === 0) {
        notify({ title: "Screenshot sent to the agent", level: "info", timeout: 3000 });
        closeOverlay(props().overlay);
        return;
      }
      this.error = /blocked/.test(r?.stderr ?? "") ? "The agent is waiting for an answer to its own question. Answer it, then send again." : `Couldn't send: ${(r?.stderr ?? "").trim().slice(0, 200)}`;
      cx.notify();
    });
  }

  render(cx) {
    const t = theme();
    const list = agents();
    const btn = (id, label, act, strong = false, off = false) => div().id(id).px(12).py(6).rounded(6).text_size(12.5).flex_none()
      .when(off, (el) => el.opacity(0.5))
      .when(!off, (el) => el.cursor_pointer().on_click(act))
      .when(strong, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(!strong, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .child(label);
    const pasteKey = (e) => (e.modifiers?.platform || e.modifiers?.control) && String(e.key).toLowerCase() === "v";
    return v_flex().id("shot").track_focus(this.handle).size_full().bg(t.popover).text_color(t.foreground).p(16).gap(12).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); return; }
        if (pasteKey(e)) { this.add(null, cx); cx.stop_propagation(); }
      })
      .child(h_flex().gap(8).items_center()
        .child(svg("mods/shot/camera.svg").size(16).text_color(t.muted))
        .child(div().font_semibold().child("Screenshot to agent"))
        .child(div().flex_1())
        .child(div().id("shot-close").px(4).text_color(t.dim).cursor_pointer().on_click(() => closeOverlay(props().overlay)).child("✕")))
      .child(v_flex().gap(4)
        .child(div().text_size(11.5).text_color(t.dim).child("Session"))
        .child(h_flex().gap(6).flex_wrap()
          .when(list.length === 0, (el) => el.child(div().text_size(12).text_color(t.dim).child("No agent sessions open.")))
          .children(list.map((a) => div().id(`shot-to-${a.address}`).px(9).py(4).rounded(6).text_size(12).cursor_pointer()
            .when(a.address === this.target, (el) => el.bg(t.selected).text_color(t.foreground).border_1().border_color(t.input))
            .when(a.address !== this.target, (el) => el.border_1().border_color(t.border).text_color(t.muted))
            .on_click((_e, cx) => { this.target = a.address; cx.notify(); })
            .child(`${a.space_name || a.address} · ${a.tab_name || a.program?.name || ""}`)))))
      .child(v_flex().id("shot-drop").flex_1().min_h(150).rounded(8).border_1().border_color(t.input).bg(t.background).p(10).gap(8)
        .on_drop((e, cx) => { for (const p of (e.paths ?? []).slice(0, 5)) this.add(p, cx); })
        .when(this.shots.length === 0, (el) => el.items_center().justify_center()
          .child(div().text_size(14).text_color(t.muted).child("Paste a screenshot here: ⌘V / Ctrl+V"))
          .child(div().text_size(11.5).text_color(t.dim).child("or drop an image file")))
        .when(this.shots.length > 0, (el) => el.child(h_flex().gap(8).flex_wrap().children(this.shots.map((s, i) =>
          v_flex().gap(3).child(image(s.preview).w(150).h(100))
            .child(h_flex().gap(6).items_center()
              .child(div().max_w(120).truncate().text_size(10.5).text_color(t.dim).child(s.rel.split("/").pop()))
              .child(div().id(`shot-rm-${i}`).text_size(11).text_color(t.dim).cursor_pointer().on_click((_e, cx) => { this.shots.splice(i, 1); cx.notify(); }).child("✕"))))))))
      .child(div().rounded(6).border_1().border_color(t.border).p(6).child(Textarea.new(this.comment).h(64)))
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(11.5).text_color(t.dim).child("Send as"))
        .children([["attach", "Screenshot (@)"], ["path", "Path to the file"]].map(([v, label]) => {
          const on = (shared(MODE) ?? "attach") === v;
          return div().id(`shot-mode-${v}`).px(8).py(3).rounded(6).text_size(11.5).cursor_pointer()
            .when(on, (el) => el.bg(t.selected).text_color(t.foreground))
            .when(!on, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) => { setShared(MODE, v); cx.notify(); }).child(label);
        }))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child((shared(MODE) ?? "attach") === "attach" ? "The model sees the picture (if it can see images)" : "For models without images: the agent opens the file itself")))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .child(h_flex().gap(8).items_center()
        .child(btn("shot-paste", "Paste from clipboard", (_e, cx) => this.add(null, cx)))
        .child(div().flex_1().text_size(11).text_color(t.dim).child("Kept in the project's .finch/shots/, out of git"))
        .child(btn("shot-send", this.sending ? "Sending…" : "Send", (_e, cx) => this.send(cx), true, !this.target || !this.shots.length || this.sending)));
  }
}
