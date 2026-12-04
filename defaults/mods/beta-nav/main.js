// Finch (beta): the switch above the work area of PA-Advanced Beta: Terminals, Tasks, Workflows.
// They are the "center" stack's children; Tasks and Workflows keep running while hidden.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run, theme } from "finch";

const VIEWS = [["main", "Terminals"], ["board", "Tasks"], ["flows", "Workflows"]];

function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) { const f = find(c, id); if (f) return f; }
  return null;
}

export default class BetaNav extends View {
  render() {
    const t = theme();
    const on = find(layout(), "center")?.active ?? "main";
    return h_flex().size_full().px(10).gap(4).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .children(VIEWS.map(([id, label]) => div().id(`beta-${id}`).px(10).py(3).rounded(6).text_size(12.5).cursor_pointer()
        .when(on === id, (el) => el.bg(t.selected).text_color(t.foreground))
        .when(on !== id, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(() => run("layout.select", { stack: "center", child: id }))
        .child(label)))
      .child(div().flex_1())
      .child(div().px(6).rounded(4).border_1().border_color(t.border).text_size(10.5).text_color(t.dim).child("BETA"));
  }
}
