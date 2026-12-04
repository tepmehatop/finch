// Finch auto-retry: what a stopped agent's screen says, without the host
// (tested in scripts/retry.test.ts).
//
// Only the CLI's own error line counts ("✕ [API Error: 500 …]", "Request failed …",
// "usage limit reached …"), and only when nothing the AI wrote comes after it: the
// screen also shows the AI's answers, which can mention "500", "timed out" or "429"
// without anything having failed (that sent "Continue…" after finished work).

// A line the CLI prints for a failed request, after its marks (✕, ⎿, │).
const ERROR_LINE = /^(?:\[?API Error\b|\[?Ошибка API\b|Request failed\b|Запрос не выполнен\b|Error:\s|Ошибка:\s|.*\b(?:usage limit reached|limit will reset|rate limit exceeded|quota exceeded|too many requests)\b)/i;
// The start of something the AI wrote (Qwen Code / GigaCode: ✦, ◆; Claude: ⏺).
const ANSWER = /^[✦◆⏺]/;
const TRANSIENT = /(API Error|Request failed|overloaded|\b5\d\d\b|Internal Server Error|Service Unavailable|Bad Gateway|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|Connection (?:error|reset|refused)|network error|stream (?:error|closed)|timed? ?out)/i;
const LIMIT = /(usage limit|rate limit|limit reached|limit exceeded|quota|too many requests|\b429\b)/i;
const RESET = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;
// How near the end the error line must be (the input box and hints come after it).
const NEAR_END = 12;

const bare = (line) => line.trim().replace(/^[✕✖×⎿│\s]+/, "");

/** What to do about a stopped agent whose screen ends with `text`:
 *  null (nothing), { kind: "error" } or { kind: "limit", at: ms | null }. */
export function diagnose(text, now = Date.now()) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-NEAR_END);
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (ERROR_LINE.test(bare(lines[i]))) { at = i; break; }
  }
  if (at < 0) return null;
  // The AI wrote something after the error: it went on, nothing to retry.
  if (lines.slice(at + 1).some((l) => ANSWER.test(l))) return null;
  const error = lines.slice(at, at + 3).join("\n");
  if (LIMIT.test(error)) return { kind: "limit", at: resetTime(error, now) };
  if (TRANSIENT.test(error)) return { kind: "error" };
  return null;
}

/** "resets 3pm", "resets at 15:30": the next such moment after `now`, or null. */
export function resetTime(text, now = Date.now()) {
  const m = RESET.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime() + 60 * 1000;
}
