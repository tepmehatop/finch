import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, shared, openOverlay } from "finch";

// Finch: the bell. New notifications (an agent needed you or finished while you looked
// elsewhere, and still does) are counted in their color; a click opens the list (mods/inbox).
function bell(t, list) {
  const inbox = shared("finch.inbox");
  const fresh = (Array.isArray(inbox) ? inbox : []).filter((e) => !e.read && list.some((a) => a.address === e.terminal && a.status === e.kind));
  const kind = fresh.some((e) => e.kind === "blocked") ? "blocked" : fresh.length ? "done" : null;
  return h_flex().id("inbox-bell").flex_none().gap(4).items_center().cursor_pointer().tooltip("Notifications")
    .text_color(kind ? t[kind] : t.dim).hover((s) => s.text_color(t.foreground))
    .on_click(() => openOverlay({ mod: "inbox", kind: "popup", width: 380, height: 460 }))
    .child(svg("mods/inbox/bell.svg").size(13))
    .when(fresh.length > 0, (el) => el.child(String(fresh.length)));
}


export default class WorkspaceStatus extends View {
  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(t) {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} ${needs === 1 ? "needs" : "need"} you`))))
      .child(div().flex_1())
      .child(bell(t, list))
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
