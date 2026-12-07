import { expect, test } from "bun:test";
import { cardText, cards, continuePrompt, dueNow, full, handoverFile, handoverPrompt, handoverReady, limitOf, missingExcludes, parseChecklist, progress } from "../defaults/mods/longwork/model.js";

test("a checklist reads as title, steps and progress", () => {
  const c = parseChecklist("# Перенос API на v2\n\n- [x] схема\n- [X] клиент\n- [ ] тесты\n  * [ ] вложенный шаг\nтекст\n- обычный пункт\n");
  expect(c?.title).toBe("Перенос API на v2");
  expect(c?.items.map((i) => i.done)).toEqual([true, true, false, false]);
  expect(progress(c)).toBe("2/4");
  expect(parseChecklist("# только заголовок\n")).toBe(null);
  expect(parseChecklist(null)).toBe(null);
  expect(progress(null)).toBe(null);
});

test("Finch's files go to .git/info/exclude once", () => {
  const add = missingExcludes("# git ls-files --others --exclude-from=.git/info/exclude\n*.log");
  expect(add).toBe("\n# Finch: its notes about agents' work\n/.finch/checklist.md\n/.finch/handover/\n");
  expect(missingExcludes(`x\n${add}`)).toBe("");
  expect(missingExcludes("")).toBe("# Finch: its notes about agents' work\n/.finch/checklist.md\n/.finch/handover/\n");
});

test("the limit, and when a session is full", () => {
  expect(limitOf(undefined)).toBe(80000);
  expect(limitOf(5000)).toBe(80000);
  expect(limitOf(120000)).toBe(120000);
  expect(limitOf(9e9)).toBe(1000000);
  expect(full(79999, 80000)).toBe(false);
  expect(full(80000, 80000)).toBe(true);
});

test("a handover: file name, what each session is told, when the file is ready", () => {
  const file = handoverFile(new Date(2026, 11, 7, 9, 5).getTime());
  expect(file).toBe(".finch/handover/2026-12-07-0905.md");
  expect(handoverPrompt(file)).toContain(file);
  expect(handoverPrompt(file)).toContain("ПЕРЕДАЧА ГОТОВА");
  expect(continuePrompt(file, true)).toContain(".finch/checklist.md");
  expect(continuePrompt(file, false)).not.toContain("checklist");
  expect(handoverReady("short")).toBe(false);
  expect(handoverReady(`## Цель\n${"x".repeat(80)}\n## Осталось\n- тесты`)).toBe(true);
});

test("cards: ask when full, follow a handover, auto hands over between turns", () => {
  const row = (over = {}) => ({ address: "t1", name: "api", context: 90000, status: "idle", ...over });
  const [c] = cards([row()], 80000, "ask");
  expect(c.kind).toBe("full");
  expect(cardText(c, 80000).title).toBe("api: the context is almost full");
  expect(cardText(c, 80000).body.startsWith("90K tokens at the last request (limit 80K).")).toBe(true);
  expect(cards([row()], 80000, "ask", { "full:t1": true })).toEqual([]);
  expect(cards([row({ context: 1000 })], 80000, "ask")).toEqual([]);
  // Auto: no "full" card, the session is due between turns only.
  expect(cards([row()], 80000, "auto")).toEqual([]);
  expect(dueNow([row(), row({ address: "t2", status: "working" })], 80000, "auto").map((r) => r.address)).toEqual(["t1"]);
  expect(dueNow([row()], 80000, "ask")).toEqual([]);
  const writing = row({ job: { phase: "writing", file: ".finch/handover/x.md" } });
  expect(cards([writing], 80000, "ask")[0].kind).toBe("writing");
  expect(dueNow([writing], 80000, "auto")).toEqual([]);
  const opened = row({ job: { phase: "opened" } });
  expect(cards([opened], 80000, "ask")[0].kind).toBe("opened");
  expect(cards([opened], 80000, "ask", { "opened:t1": true })).toEqual([]);
  expect(cardText(cards([row({ job: { phase: "failed", error: "no file" } })], 80000, "ask")[0]).body).toBe("no file");
});
