// Finch permissions: GigaCode CLI's "may I run this?" dialog read from the screen, and
// the person's rules matched against it (tested in scripts/permissions.test.ts).
//
// GigaCode (a Qwen Code fork) asks before a shell command, a file edit or another tool:
//   ? Запуск команды python3 tools/sync.py (sync cases) ←      (0.15: "?  Shell python3 …")
//      python3 tools/sync.py
//    Разрешить выполнение: 'python3'?                          (Allow execution of: 'python3'?)
//    › 1. Да, разрешить один раз                                (Yes, allow once)
//      2. Всегда разрешать run 'python3 *' commands в этом проекте
//      3. Всегда разрешать … для этого пользователя
//      4. Нет, предложить изменения (esc)
// A number key picks an option at once, so Finch answers with the option's number.

const strip = (l) => l.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "");
const ONCE = /(allow once|разрешить один раз|один раз)/i;
const PROJECT = /(this project|этом проекте)/i;
const USER = /(this user|этого пользователя|always allow|всегда разрешать)/i;
const NO = /^(no|нет)(?![a-zа-яё])/i;
const ROOT = /(?:allow execution of|разрешить выполнение)\s*:?\s*(.+?)\??$/i;
const EDIT = /(apply this change|применить это изменение|allow (?:edit|write)|разрешить (?:изменение|запись))/i;
const HEAD = /^\?\s+(.*?)\s*←?\s*$/;
// Words GigaCode puts before the command in the header, in its languages and versions.
const VERBS = /^(?:shell|run(?: shell)? command|запуск команды|выполнить команду|bash)\s+/i;

/** The dialog on `screen` (its text), or null: { tool, command, roots, options: [{n, text, kind}],
 *  selected, key } — `key` identifies this one question (the same text twice is one question). */
export function readDialog(screen) {
  const lines = String(screen ?? "").split("\n").map(strip).filter(Boolean).slice(-40);
  const once = lines.findLastIndex((l) => ONCE.test(l) && /^(?:[›●>]\s*)?\d\.\s/.test(l));
  if (once < 0) return null;
  const options = [];
  let selected = null;
  for (let i = once; i < lines.length; i++) {
    const m = /^([›●>])?\s*(\d)\.\s+(.*)$/.exec(lines[i]);
    if (!m) { if (options.length) break; continue; }
    const text = m[3].trim();
    const kind = ONCE.test(text) ? "once" : NO.test(text) ? "no" : PROJECT.test(text) ? "project" : USER.test(text) ? "user" : "other";
    options.push({ n: Number(m[2]), text, kind });
    if (m[1]) selected = Number(m[2]);
  }
  // The question above the options: its header, the command, the root line.
  let head = null, roots = [], edit = false, below = [];
  for (let i = once - 1; i >= Math.max(0, once - 14); i--) {
    const l = lines[i];
    const r = ROOT.exec(l);
    if (r) roots = r[1].split(/,\s*/).map((s) => s.replace(/^['"`]|['"`]$/g, "").trim()).filter(Boolean);
    if (EDIT.test(l)) edit = true;
    const h = HEAD.exec(l);
    if (h) { head = h[1]; break; }
    below.unshift(l);
  }
  // No header yet: the dialog is still being drawn (or scrolled off); read it next time.
  if (!head) return null;
  let headText = (head ?? "").replace(/\s*\([^()]*\)\s*$/, "").trim();
  const shell = roots.length > 0 || VERBS.test(headText);
  let tool = shell ? "shell" : edit ? "edit" : (headText.split(/\s+/)[0] || "tool").toLowerCase();
  if (/^(edit|writefile|write|replace|правка|запись)/i.test(headText)) tool = "edit";
  // The command itself: the header's, after its verb (lines below it can be a wrapped warning).
  const command = (tool === "shell" ? headText.replace(VERBS, "") : headText.replace(/^\S+\s+/, "")).trim();
  if (!roots.length && tool === "shell") roots = [command.split(/\s+/)[0]].filter(Boolean);
  return { tool, command, roots, options, selected, key: `${tool}|${command}` };
}

/** Whether `pattern` (`*` is anything, case kept) covers `text`. */
export function covers(pattern, text) {
  const p = String(pattern ?? "").trim();
  if (!p || p === "*") return true;
  const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s");
  return re.test(String(text ?? "").trim());
}

/** The rule that decides `d` in `project`, or null. A project's own rules come before
 *  everyone's; a refusal beats a permission of the same reach. */
export function decide(rules, d, project) {
  const fits = (r) => (r.tool === "*" || r.tool === d.tool) && covers(r.pattern, d.command);
  const mine = (rules ?? []).filter((r) => r.scope === "project" && r.project === project && fits(r));
  const all = (rules ?? []).filter((r) => r.scope === "all" && fits(r));
  for (const set of [mine, all]) {
    const deny = set.find((r) => r.decision === "deny");
    if (deny) return deny;
    const allow = set.find((r) => r.decision === "allow");
    if (allow) return allow;
  }
  return null;
}

/** The pattern a "always" answer stands for: GigaCode's own (`'python3 *'` in the option),
 *  else the command's first word and anything after it. */
export function patternFor(d, option) {
  const own = /'([^']+)'/.exec(option?.text ?? "")?.[1];
  if (own && own.includes("*")) return own;
  if (d.tool !== "shell") return "*";
  const root = d.roots[0] ?? d.command.split(/\s+/)[0];
  return root ? `${root} *` : "*";
}

/**
 * Finch: in a session under a project guard that keeps questions for a person
 * (`.finch/guard.json` finch.permissions "manual"), a rule may only deny: an "allow"
 * would answer, for the person, a question the guard meant for them.
 */
export function decideFor(rules, d, project, guarded) {
  return decide(guarded ? (rules ?? []).filter((r) => r.decision === "deny") : rules, d, project);
}

/** Whether a terminal record is guarded with questions kept for a person. */
export const manual = (t) => t?.guard?.permissions === "manual";
