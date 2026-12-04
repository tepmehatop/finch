import { expect, test } from "bun:test";
import { diagnose, resetTime } from "../defaults/mods/retry/rules.js";

test("provider errors are retried; normal endings are not", () => {
  expect(diagnose("⎿ API Error: 529 {\"type\":\"overloaded_error\"}")).toEqual({ kind: "error" });
  expect(diagnose("[API Error: fetch failed]")).toEqual({ kind: "error" });
  expect(diagnose("Done. All 12 tests pass.\n> ")).toBeNull();
});

test("GigaCode's error line is retried; the AI's own words are not", () => {
  const box = "────────────\n>   Введите сообщение или @путь/к/файлу\n────────────\n  ? — горячие клавиши";
  expect(diagnose(`> сделай задачу\n✕ [API Error: 500 Internal Server Error]\n${box}`)).toEqual({ kind: "error" });
  expect(diagnose(`✕ [API Error: Connection error.]\n${box}`)).toEqual({ kind: "error" });
  // Finished work that mentions errors, codes and timeouts (what sent "Продолжай…" after done work).
  expect(diagnose(`✦ Готово. Сервер больше не отдаёт 500 Internal Server Error, тест на timeout исправлен.\n${box}`)).toBeNull();
  expect(diagnose(`✦ Tests: 550 passed, 0 failed. Retry on 429 added.\n${box}`)).toBeNull();
  expect(diagnose(`  ● Shell npm test\n    Error: expected 1 to be 2\n✦ Исправил падающий тест.\n${box}`)).toBeNull();
  // An error the AI got past: it answered after it.
  expect(diagnose(`✕ [API Error: 503 Service Unavailable]\n✦ Продолжаю: файл обновлён.\n${box}`)).toBeNull();
});

test("a usage limit waits for its reset time", () => {
  const now = new Date(2026, 10, 27, 10, 0).getTime();
  const r = diagnose("Claude usage limit reached. Your limit will reset at 3pm.", now);
  expect(r?.kind).toBe("limit");
  expect(new Date(r!.at!).getHours()).toBe(15);
  expect(new Date(resetTime("resets 09:30", now)!).getDate()).toBe(28); // already past today: tomorrow
  expect(resetTime("no time here", now)).toBeNull();
});
