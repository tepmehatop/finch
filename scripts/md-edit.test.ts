import { expect, test } from "bun:test";
import { addColumn, addRow, blockAt, blocks, continueList, format, formatTable, imageMarkdown, itemBody, outline, toggleTask, words } from "../defaults/mods/file-tab/md-edit.js";

const sel = (start: number, end = start) => ({ start, end });

test("wrapping toggles: bold, italic, code, strike", () => {
  const a = format("make it loud", sel(8, 12), "bold");
  expect(a.value).toBe("make it **loud**");
  expect(a.sel).toEqual(sel(10, 14));
  // Again on the same selection: plain again.
  expect(format(a.value, a.sel, "bold").value).toBe("make it loud");
  // Selected with its markers: unwrapped too.
  expect(format("**x**", sel(0, 5), "bold").value).toBe("x");
  // Italic doesn't eat bold.
  expect(format("**x**", sel(2, 3), "italic").value).toBe("***x***");
  // Nothing selected: a placeholder, selected.
  const c = format("ab", sel(1), "code");
  expect(c.value).toBe("a`code`b");
  expect(c.value.slice(c.sel.start, c.sel.end)).toBe("code");
  expect(format("x", sel(0, 1), "strike").value).toBe("~~x~~");
});

test("line actions: headings, lists, checklist, quote, toggle and renumber", () => {
  expect(format("title", sel(2), "h2").value).toBe("## title");
  expect(format("# title", sel(2), "h2").value).toBe("## title");
  expect(format("## title", sel(2), "h2").value).toBe("title");
  const two = "one\ntwo";
  expect(format(two, sel(0, 7), "ul").value).toBe("- one\n- two");
  expect(format("- one\n- two", sel(0, 11), "ul").value).toBe("one\ntwo");
  expect(format(two, sel(0, 7), "ol").value).toBe("1. one\n2. two");
  expect(format("- one", sel(0), "task").value).toBe("- [ ] one");
  expect(format("- [ ] one", sel(0), "ul").value).toBe("- one");
  expect(format("a\nb", sel(0, 3), "quote").value).toBe("> a\n> b");
  expect(format("- a\n  - b", sel(0, 9), "indent").value).toBe("  - a\n    - b");
  expect(format("  - a", sel(0), "outdent").value).toBe("- a");
});

test("link, code block, table, divider", () => {
  const l = format("see docs", sel(4, 8), "link");
  expect(l.value).toBe("see [docs](https://)");
  expect(l.value.slice(l.sel.start, l.sel.end)).toBe("https://");
  expect(format("https://x.ru", sel(0, 12), "link").value).toBe("[text](https://x.ru)");
  expect(format("a", sel(1), "block").value).toBe("a\n```\ncode\n```\n");
  expect(format("", sel(0), "table").value).toBe("| Column | Column |\n| --- | --- |\n|  |  |\n");
  expect(format("text", sel(4), "rule").value).toBe("text\n\n---\n\n");
});

test("Enter continues lists, checklists, numbers and quotes; an empty item ends the list", () => {
  const typed = (before: string, at: number) => continueList(before, before.slice(0, at) + "\n" + before.slice(at), at + 1);
  expect(typed("- one", 5)).toEqual({ value: "- one\n- ", cursor: 8 });
  expect(typed("  - [x] done", 12)).toEqual({ value: "  - [x] done\n  - [ ] ", cursor: 21 });
  expect(typed("3. three", 8)).toEqual({ value: "3. three\n4. ", cursor: 12 });
  expect(typed("> said", 6)).toEqual({ value: "> said\n> ", cursor: 9 });
  // Empty item: the marker goes, no new line.
  expect(typed("- one\n- ", 8)).toEqual({ value: "- one\n", cursor: 6 });
  // Not a list, inside a code block, or more than a newline typed: nothing.
  expect(typed("plain", 5)).toBe(null);
  expect(typed("```\n- x", 7)).toBe(null);
  expect(continueList("- a", "- ab", 4)).toBe(null);
});

const doc = `---
title: x
---
# Guide

Intro line one
line two

- [ ] first
  more of first
- [x] second
  - nested
1. numbered

| A | B |
|---|---|
| 1 | 2 |

> quote
> more

\`\`\`js
# not a heading
- not an item
\`\`\`

---
## End`;

test("the document splits into blocks with offsets that point back at the text", () => {
  const list = blocks(doc);
  expect(list.map((b) => b.kind)).toEqual(["front", "heading", "para", "item", "item", "item", "item", "table", "quote", "code", "rule", "heading"]);
  for (const b of list) expect(doc.slice(b.start, b.end)).toBe(b.src);
  const first = list[3];
  expect(first.task).toBe(true);
  expect(first.done).toBe(false);
  expect(first.src).toBe("- [ ] first\n  more of first");
  expect(itemBody(first)).toBe("first\nmore of first");
  expect(list[5].indent).toBe(2);
  expect(list[6].ordered).toBe(true);
  // Ticking a box changes only that "[ ]".
  const ticked = toggleTask(doc, first.box);
  expect(ticked.replace("- [x] first", "- [ ] first")).toBe(doc);
  expect(toggleTask(ticked, first.box)).toBe(doc);
  expect(toggleTask(doc, list[4].box).includes("- [ ] second")).toBe(true);
  expect(toggleTask(doc, 0)).toBe(doc);
  // The outline skips code; blockAt finds the block under an offset.
  expect(outline(list).map((h) => `${h.level}:${h.title}`)).toEqual(["1:Guide", "2:End"]);
  expect(blockAt(list, doc.indexOf("more of first"))).toBe(3);
  expect(blockAt(list, 0)).toBe(0);
});

test("tables line up, keep alignment, grow by a row or a column", () => {
  expect(formatTable("|a|bbbb|\n|:-:|--:|\n|long cell|1|")).toBe("| a         | bbbb |\n| :-------: | ---: |\n| long cell |    1 |");
  expect(addRow("| A | B |\n|---|---|\n| 1 | 2 |")).toBe("| A   | B   |\n| --- | --- |\n| 1   | 2   |\n|     |     |");
  expect(addColumn("| A |\n|---|\n| 1 |")).toBe("| A   | Column |\n| --- | ------ |\n| 1   |        |");
  expect(formatTable("| a \\| b | c |\n|---|---|")).toBe("| a \\| b | c   |\n| ------ | --- |");
});

test("words and pasted images", () => {
  expect(words("# Привет, мир\n\nIt's **two** words?\n```\ncode here\n```")).toBe(5);
  expect(imageMarkdown("assets/image 1.png")).toBe("![](assets/image%201.png)");
});
