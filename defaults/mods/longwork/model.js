// Finch: long tasks without the host (tested by scripts/longwork.test.ts).
//
// - Task checklist: GigaCode keeps a big task's plan in `.finch/checklist.md` in the folder
//   it was started in (it is told how in its instructions, src/agent_setup.rs); Finch reads
//   it and shows how far it is ("9/20").
// - Session handover: when a session's context fills up, GigaCode writes what a fresh session
//   needs into `.finch/handover/<time>.md`, and Finch starts a new session from that file.

export const CHECKLIST = ".finch/checklist.md";
export const HANDOVER_DIR = ".finch/handover";
/** Lines Finch adds to the repository's .git/info/exclude: its files never show as changes. */
export const EXCLUDES = ["/.finch/checklist.md", "/.finch/handover/"];

/** The checklist file's contents: { title, items: [{ text, done }], done, total } or null. */
export function parseChecklist(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let title = "";
  const items = [];
  for (const line of text.split("\n")) {
    const h = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (h && !title) { title = h[1]; continue; }
    const m = line.match(/^\s*[-*+]\s+\[( |x|X)\]\s+(.*?)\s*$/);
    if (m) items.push({ text: m[2], done: m[1] !== " " });
  }
  if (!items.length) return null;
  const done = items.filter((i) => i.done).length;
  return { title, items, done, total: items.length };
}

/** "9/20", or null. */
export const progress = (c) => (c ? `${c.done}/${c.total}` : null);

/** Lines to append to an exclude file so Finch's files stay out of git status ("" if none). */
export function missingExcludes(text) {
  const have = new Set(String(text ?? "").split("\n").map((l) => l.trim()));
  const add = EXCLUDES.filter((l) => !have.has(l));
  if (!add.length) return "";
  const head = String(text ?? "");
  return `${head && !head.endsWith("\n") ? "\n" : ""}# Finch: its notes about agents' work\n${add.join("\n")}\n`;
}

/** Context limit setting: tokens, 20K to 1M, default 80K. */
export function limitOf(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 20_000 ? Math.min(n, 1_000_000) : 80_000;
}

/** Whether a session should be handed over: its context at the last request over the limit. */
export const full = (context, limit) => Number(context) >= limitOf(limit);

/** The handover file for a moment: `.finch/handover/2026-12-07-1530.md` (local time). */
export function handoverFile(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${HANDOVER_DIR}/${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.md`;
}

/** What the old session is asked (Russian: GigaCode works in Russian here). */
export function handoverPrompt(file) {
  return [
    "Finch: контекст этой сессии почти заполнен, работу продолжит новая сессия.",
    `Запиши передачу в файл ${file} (создай папку, если её нет). Разделы:`,
    "1. Цель — что нужно получить в итоге.",
    "2. Сделано — что уже готово и проверено (файлы, коммиты).",
    "3. Осталось — следующие шаги по порядку, первый — самый ближайший.",
    "4. Решения — что выбрали и почему, что пробовали и отбросили.",
    "5. Важное — файлы, команды запуска и проверки, ловушки.",
    `Если ведёшь ${CHECKLIST}, обнови в нём отметки.`,
    "Больше ничего не делай. Когда файл записан, ответь одной строкой: ПЕРЕДАЧА ГОТОВА.",
  ].join("\n");
}

/** The new session's first message. */
export function continuePrompt(file, hasChecklist) {
  return [
    `Finch: это продолжение работы предыдущей сессии. Прочитай ${file} — там цель, что сделано и что осталось.`,
    hasChecklist ? `План задачи — в ${CHECKLIST}: продолжай с первого неотмеченного пункта.` : null,
    "Продолжай с раздела «Осталось». Не переделывай то, что в «Сделано», без причины.",
  ].filter(Boolean).join("\n");
}

/** Whether the handover file is written: there, and with the "Осталось"/"Remaining" part. */
export function handoverReady(text) {
  return typeof text === "string" && text.trim().length > 80 && /осталось|remaining|next/i.test(text);
}

/**
 * The cards to show for GigaCode sessions. `rows`: [{ address, name, context, status, job }],
 * `job`: { phase: "writing" | "opened", file } or undefined. `seen`: card keys dismissed.
 */
export function cards(rows, limit, mode, seen = {}) {
  const out = [];
  for (const r of rows ?? []) {
    if (r.job?.phase === "writing") out.push({ kind: "writing", key: `writing:${r.address}`, ...r });
    else if (r.job?.phase === "opened") { if (!seen[`opened:${r.address}`]) out.push({ kind: "opened", key: `opened:${r.address}`, ...r }); }
    else if (r.job?.phase === "failed") { if (!seen[`failed:${r.address}`]) out.push({ kind: "failed", key: `failed:${r.address}`, ...r }); }
    else if (mode !== "auto" && full(r.context, limit) && !seen[`full:${r.address}`]) out.push({ kind: "full", key: `full:${r.address}`, ...r });
  }
  return out;
}

/** In "auto" mode: sessions to hand over now (full, and between turns). */
export function dueNow(rows, limit, mode) {
  if (mode !== "auto") return [];
  return (rows ?? []).filter((r) => !r.job && full(r.context, limit) && r.status !== "working" && r.status !== "waiting");
}

const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n ?? 0));

/** A card's words (English; the app translates them). */
export function cardText(c, limit) {
  switch (c.kind) {
    case "full":
      return { title: `${c.name}: the context is almost full`, body: `${k(c.context)} tokens at the last request (limit ${k(limitOf(limit))}). Hand the work over to a new session: GigaCode writes what's done and what's left, and a new session goes on from there.` };
    case "writing":
      return { title: `${c.name}: writing the handover`, body: `GigaCode is writing ${c.job.file}. A new session opens when it's done.` };
    case "opened":
      return { title: `${c.name}: handed over`, body: "A new session continues the work in a new tab. The old one stays open: close it when you're sure." };
    case "failed":
      return { title: `${c.name}: no handover`, body: String(c.job?.error ?? "The handover file didn't appear.") };
    default:
      return { title: "", body: "" };
  }
}
