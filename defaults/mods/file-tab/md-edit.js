// Finch: Markdown editing without the host (tested by scripts/md-edit.test.ts). Used by the
// file tab's Markdown editor (main.js): formatting from the toolbar and keys, lists that
// continue on Enter, the document split into blocks (the preview edits one block at a time),
// clickable task boxes, the outline, tables lined up, word count.
//
// Offsets are JavaScript string indices (UTF-16), the same as the editors' selections.

// ── formatting ──

const WRAP = { bold: ["**", "**"], italic: ["*", "*"], strike: ["~~", "~~"], code: ["`", "`"] };
const LINE = { h1: "# ", h2: "## ", h3: "### ", ul: "- ", ol: "1. ", task: "- [ ] ", quote: "> " };
const MARK = /^(\s*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )/;

/** The toolbar: [id, label, tooltip] or ["|"] for a divider. */
export const TOOLS = [
  ["bold", "B", "Bold (⌘B)"], ["italic", "I", "Italic (⌘I)"], ["strike", "S", "Strikethrough (⌘⇧X)"], ["code", "</>", "Inline code (⌘E)"],
  ["|"], ["h1", "H1", "Heading 1 (⌘1)"], ["h2", "H2", "Heading 2 (⌘2)"], ["h3", "H3", "Heading 3 (⌘3)"],
  ["|"], ["ul", "•", "Bulleted list"], ["ol", "1.", "Numbered list"], ["task", "☐", "Checklist"], ["quote", "❝", "Quote"],
  ["outdent", "⇤", "Outdent (⌘[)"], ["indent", "⇥", "Indent (⌘])"],
  ["|"], ["link", "Link", "Link (⌘K)"], ["block", "```", "Code block"], ["table", "Table", "Table"], ["rule", "—", "Divider"],
];

/** Keys (as the app spells them: `cmd` on every platform) → toolbar ids. */
export const KEYS = {
  "cmd-b": "bold", "cmd-i": "italic", "cmd-e": "code", "cmd-shift-x": "strike", "cmd-k": "link",
  "cmd-1": "h1", "cmd-2": "h2", "cmd-3": "h3", "cmd-]": "indent", "cmd-[": "outdent",
};

const lineStart = (v, at) => v.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (v, at) => { const i = v.indexOf("\n", at); return i < 0 ? v.length : i; };

/**
 * One toolbar action on `value` with the selection `sel` ({start, end}): { value, sel },
 * the new text and what to select after. Wrapping toggles (bold twice is plain again);
 * line actions apply to every line the selection touches and toggle when all have it.
 */
export function format(value, sel, id) {
  const start = Math.min(sel.start, sel.end), end = Math.max(sel.start, sel.end);
  const picked = value.slice(start, end);
  const put = (from, to, text, s, e) => ({ value: value.slice(0, from) + text + value.slice(to), sel: { start: s, end: e } });
  if (WRAP[id]) {
    const [a, b] = WRAP[id];
    // Already wrapped, inside or around the selection: unwrap.
    if (picked.length >= a.length + b.length && picked.startsWith(a) && picked.endsWith(b) && !(id === "italic" && picked.startsWith("**") && !picked.startsWith("***")))
      return put(start, end, picked.slice(a.length, picked.length - b.length), start, end - a.length - b.length);
    if (value.slice(start - a.length, start) === a && value.slice(end, end + b.length) === b && !(id === "italic" && value.slice(start - 2, start) === "**" && value.slice(start - 3, start) !== "***"))
      return put(start - a.length, end + b.length, picked, start - a.length, end - a.length);
    const inner = picked || (id === "code" ? "code" : "text");
    return put(start, end, a + inner + b, start + a.length, start + a.length + inner.length);
  }
  if (LINE[id] || id === "indent" || id === "outdent") {
    const from = lineStart(value, start);
    const to = lineEnd(value, end > start && value[end - 1] === "\n" ? end - 1 : end);
    const lines = value.slice(from, to).split("\n");
    let out;
    if (id === "indent") out = lines.map((l) => (l ? `  ${l}` : l));
    else if (id === "outdent") out = lines.map((l) => l.replace(/^( {1,2}|\t)/, ""));
    else {
      const want = LINE[id];
      const has = (l) => (id === "ol" ? /^\s*\d+[.)] /.test(l) : l.replace(/^\s*/, "").startsWith(want) && (id !== "ul" || !/^\s*[-*+] \[[ xX]\] /.test(l)));
      const all = lines.filter((l) => l.trim()).every(has) && lines.some((l) => l.trim());
      let n = 0;
      out = lines.map((l) => {
        if (!l.trim() && lines.length > 1) return l;
        const indent = l.match(/^\s*/)[0];
        const bare = l.slice(indent.length).replace(MARK, "");
        if (all) return indent + bare;
        n += 1;
        return indent + (id === "ol" ? `${n}. ` : want) + bare;
      });
    }
    const text = out.join("\n");
    return put(from, to, text, from, from + text.length);
  }
  if (id === "link") {
    if (/^(https?:\/\/|www\.)\S+$/.test(picked)) {
      const text = `[text](${picked})`;
      return put(start, end, text, start + 1, start + 5);
    }
    const label = picked || "text";
    const text = `[${label}](https://)`;
    const urlAt = start + label.length + 3;
    return put(start, end, text, urlAt, urlAt + "https://".length);
  }
  if (id === "block") {
    const body = picked || "code";
    const before = start > 0 && value[start - 1] !== "\n" ? "\n" : "";
    const text = `${before}\`\`\`\n${body}\n\`\`\`\n`;
    const at = start + before.length + 4;
    return put(start, end, text, at, at + body.length);
  }
  if (id === "table") {
    const before = start > 0 && value[start - 1] !== "\n" ? "\n\n" : start > 1 && value[start - 2] !== "\n" ? "\n" : "";
    const text = `${before}| Column | Column |\n| --- | --- |\n|  |  |\n`;
    return put(start, end, text, start + before.length + 2, start + before.length + 8);
  }
  if (id === "rule") {
    const before = start > 0 && value[start - 1] !== "\n" ? "\n\n" : "\n";
    const text = `${before}---\n\n`;
    return put(start, end, text, start + text.length, start + text.length);
  }
  return { value, sel: { start, end } };
}

/**
 * Enter in a list, a checklist, a numbered list or a quote: when `after` is `before` with one
 * newline typed at `cursor - 1`, the new line gets the same marker ({ value, cursor }); Enter
 * on an empty item ends the list instead. null when it isn't that case.
 */
export function continueList(before, after, cursor) {
  if (after.length !== before.length + 1 || after[cursor - 1] !== "\n") return null;
  if (after.slice(0, cursor - 1) + after.slice(cursor) !== before) return null;
  const from = lineStart(after, cursor - 1);
  const line = after.slice(from, cursor - 1);
  if (inFence(after, from)) return null;
  const m = line.match(/^(\s*)([-*+] \[[ xX]\] |[-*+] |(\d+)([.)]) |> )(.*)$/);
  if (!m) return null;
  const [, indent, marker, num, dot, rest] = m;
  if (!rest.trim()) {
    // An empty item: take its marker away and stay on that line.
    const value = after.slice(0, from) + indent + after.slice(cursor);
    return { value, cursor: from + indent.length };
  }
  const next = num ? `${Number(num) + 1}${dot} ` : /\[[ xX]\]/.test(marker) ? marker.replace(/\[[xX]\]/, "[ ]") : marker;
  const add = indent + next;
  return { value: after.slice(0, cursor) + add + after.slice(cursor), cursor: cursor + add.length };
}

function inFence(text, at) {
  let open = false;
  for (const m of text.slice(0, at).matchAll(/^\s*(```|~~~)/gm)) open = !open;
  return open;
}

// ── blocks ──

const FENCE = /^\s{0,3}(```|~~~)/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

/**
 * The document as blocks: [{ kind, start, end, src, ... }]; `start`/`end` are offsets of the
 * block's text (no trailing newline). Kinds: heading (level, title), item (indent, task,
 * done, box: offset of the "[ ]"), code, table, quote, rule, front (front matter), para.
 * Blank lines are not blocks. Each list item is its own block, nested ones too.
 */
export function blocks(text) {
  const out = [];
  const lines = String(text ?? "").split("\n");
  const offs = [];
  let at = 0;
  for (const l of lines) { offs.push(at); at += l.length + 1; }
  const push = (kind, a, b, extra = {}) => {
    const start = offs[a];
    const end = offs[b] + lines[b].length;
    out.push({ kind, start, end, src: text.slice(start, end), ...extra });
  };
  let i = 0;
  // Front matter: --- at the very top to the next ---.
  if (lines[0] === "---") {
    const close = lines.findIndex((l, k) => k > 0 && (l === "---" || l === "..."));
    if (close > 0) { push("front", 0, close); i = close + 1; }
  }
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const fence = l.match(FENCE);
    if (fence) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trimStart().startsWith(fence[1])) j++;
      const last = Math.min(j, lines.length - 1);
      push("code", i, last);
      i = last + 1;
      continue;
    }
    const h = l.match(HEADING);
    if (h) { push("heading", i, i, { level: h[1].length, title: h[2] }); i++; continue; }
    if (RULE.test(l) && !ITEM.test(l.replace(/^(\s*[-*+])\s*$/, ""))) { push("rule", i, i); i++; continue; }
    if (/^\s*\|/.test(l)) {
      let j = i;
      while (j + 1 < lines.length && /^\s*\|/.test(lines[j + 1])) j++;
      push("table", i, j);
      i = j + 1;
      continue;
    }
    if (/^\s{0,3}>/.test(l)) {
      let j = i;
      while (j + 1 < lines.length && /^\s{0,3}>/.test(lines[j + 1])) j++;
      push("quote", i, j);
      i = j + 1;
      continue;
    }
    const item = l.match(ITEM);
    if (item) {
      const indent = item[1].length;
      let j = i;
      // Continuation: deeper-indented lines that aren't items themselves, no blank line between.
      while (j + 1 < lines.length && lines[j + 1].trim() && !ITEM.test(lines[j + 1]) && !FENCE.test(lines[j + 1]) && lines[j + 1].match(/^\s*/)[0].length > indent) j++;
      const box = item[3] ? offs[i] + item[1].length + item[2].length + l.slice(item[1].length + item[2].length).indexOf("[") : null;
      push("item", i, j, { indent, task: Boolean(item[3]), done: item[3] ? /x/i.test(item[3]) : false, box, ordered: /\d/.test(item[2]) });
      i = j + 1;
      continue;
    }
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].trim() && !FENCE.test(lines[j + 1]) && !HEADING.test(lines[j + 1]) && !ITEM.test(lines[j + 1]) && !/^\s*\|/.test(lines[j + 1]) && !/^\s{0,3}>/.test(lines[j + 1])) j++;
    push("para", i, j);
    i = j + 1;
  }
  return out;
}

/** The text with one task box flipped (`box`: the offset of its "["). */
export function toggleTask(text, box) {
  if (box == null || text[box] !== "[" || text[box + 2] !== "]") return text;
  const mark = /[xX]/.test(text[box + 1]) ? " " : "x";
  return text.slice(0, box + 1) + mark + text.slice(box + 2);
}

/** What a list item shows in the preview: its text without the marker (and indent). */
export function itemBody(b) {
  return b.src.replace(ITEM, "").replace(/\n\s+/g, "\n");
}

/** Headings, for the outline: [{ level, title, block (its index in blocks()), start }]. */
export function outline(list) {
  return list.flatMap((b, i) => (b.kind === "heading" ? [{ level: b.level, title: b.title.replace(/[*_`]/g, ""), block: i, start: b.start }] : []));
}

/** The block that holds `offset` (or the last one before it), as an index; -1 if none. */
export function blockAt(list, offset) {
  let found = -1;
  list.forEach((b, i) => { if (b.start <= offset) found = i; });
  return found;
}

// ── tables ──

const cells = (line) => {
  const s = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "\\|"; i++; continue; }
    if (s[i] === "|") { out.push(cur.trim()); cur = ""; continue; }
    cur += s[i];
  }
  out.push(cur.trim());
  return out;
};
const isRule = (row) => row.length > 0 && row.every((c) => /^:?-{1,}:?$/.test(c));

/** A table with its columns lined up (and the alignment row kept). */
export function formatTable(src) {
  const rows = src.split("\n").filter((l) => l.trim()).map(cells);
  const cols = Math.max(...rows.map((r) => r.length));
  rows.forEach((r) => { while (r.length < cols) r.push(""); });
  const ruleAt = rows.findIndex(isRule);
  const align = ruleAt >= 0 ? rows[ruleAt].map((c) => (c.startsWith(":") && c.endsWith(":") ? "c" : c.endsWith(":") ? "r" : c.startsWith(":") ? "l" : "")) : [];
  const width = Array.from({ length: cols }, (_, c) => Math.max(3, ...rows.filter((_, r) => r !== ruleAt).map((r) => r[c].length)));
  return rows.map((r, ri) => {
    if (ri === ruleAt) return `| ${width.map((w, c) => { const a = align[c]; const d = "-".repeat(Math.max(1, w - (a === "c" ? 2 : a ? 1 : 0))); return a === "c" ? `:${d}:` : a === "r" ? `${d}:` : a === "l" ? `:${d}` : d; }).join(" | ")} |`;
    return `| ${r.map((cell, c) => (align[c] === "r" ? cell.padStart(width[c]) : cell.padEnd(width[c]))).join(" | ")} |`;
  }).join("\n");
}

/** The table with an empty row at the end. */
export function addRow(src) {
  const rows = src.split("\n").filter((l) => l.trim()).map(cells);
  const cols = Math.max(...rows.map((r) => r.length));
  return formatTable(`${src.trimEnd()}\n|${" |".repeat(cols)}`);
}

/** The table with an empty column at the end ("Column" in the header row). */
export function addColumn(src) {
  const rows = src.split("\n").filter((l) => l.trim()).map(cells);
  return formatTable(rows.map((r, i) => `| ${[...r, i === 0 ? "Column" : isRule(r) ? "---" : ""].join(" | ")} |`).join("\n"));
}

// ── the rest ──

/** Words in the text, code blocks left out. */
export function words(text) {
  const prose = String(text ?? "").replace(/^(```|~~~)[\s\S]*?^\1/gm, " ").replace(/[#>*_`~|\-[\]()!]/g, " ");
  return (prose.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? []).length;
}

/** The Markdown for an image file saved next to the document. */
export const imageMarkdown = (rel) => `![](${rel.split("/").map(encodeURIComponent).join("/")})`;
