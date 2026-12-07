// Terminals pane header; props: { pane, terminal }.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, home, shared } from "finch";

// Finch: the project guard's shield on a tab (the guard mod keeps shared "finch.guard.shields":
// on green, off grey, red without a guard it should have, error yellow).
const SHIELD_RANK = { red: 4, error: 3, off: 2, on: 1 };
// Finch: a task checklist's progress on a tab ("9/20"; the longwork mod keeps shared
// "finch.checklist.counts" = { address: "9/20" }).
function checklistCount(addresses) {
  const all = shared("finch.checklist.counts") ?? {};
  return addresses.map((a) => all[a]).find(Boolean) ?? null;
}
function guardShield(addresses) {
  const all = shared("finch.guard.shields") ?? {};
  return addresses.map((a) => all[a]).filter(Boolean).sort((a, b) => (SHIELD_RANK[b] ?? 0) - (SHIELD_RANK[a] ?? 0))[0] ?? null;
}
const shieldColor = (kind, t) => ({ on: t.done, red: t.blocked, error: "#d4a72c" })[kind] ?? t.dim;
const shieldTip = { on: "Under the project guard", off: "The project guard is off here", red: "GigaCode here runs without the guard its project requires", error: "The project guard can't be given here" };



function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class TerminalsPane extends View {
  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(id, icon, command, args) {
    return div()
      .id(id)
      .p(4)
      .rounded(5)
      .text_color("#5d6168")
      .cursor_pointer()
      .hover((s) => s.bg("#ffffff0d").text_color("#d6d8db"))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(15));
  }

  render() {
    const p = this.me();
    if (!p) return div();
    const pane = p.pane;
    const g = p.program;
    const where = folder(p.cwd);
    // Shells often put the folder in their title already.
    const title = p.title || "shell";
    const dir = where && !title.includes(where) && !/^[~/]/.test(title) ? where : "";
    return h_flex()
      .id(`tm-head-${pane}`)
      .size_full()
      .pl(12)
      .pr(8)
      .gap(8)
      .items_center()
      .text_size(14)
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(g?.icon), (el) =>
        el.child(g.tint ? svg(g.icon).size(16).flex_none().text_color("#d6d8db") : image(g.icon).w(15).h(15).flex_none()),
      )
      .when(Boolean(checklistCount([p.terminal])), (el) => el.child(div().id(`tm-steps-${pane}`).flex_none().text_size(11).text_color("#8b8f95").tooltip("Task checklist: steps done").child(checklistCount([p.terminal]))))
      .when(Boolean(guardShield([p.terminal])), (el) => {
        const kind = guardShield([p.terminal]);
        return el.child(div().id(`tm-guard-${pane}`).flex_none().tooltip(shieldTip[kind]).child(svg("mods/guard/shield.svg").size(14).text_color(({ on: "#3fb950", red: "#f85149", error: "#d4a72c" })[kind] ?? "#8b8f95")));
      })
      .child(div().flex_none().max_w(320).truncate().font_semibold().text_color(p.focused ? "#e8e9eb" : "#a9adb3").child(title))
      .child(div().flex_1().truncate().text_color("#8b8f95").child(dir))
      .child(this.button(`th-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
      .child(this.button(`th-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
      .child(this.button(`th-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
      .child(this.button(`th-x-${pane}`, "close", "pane.close", { pane }));
  }
}
