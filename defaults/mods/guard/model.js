// Finch: the project guard's statuses and words, without the host (tested by
// scripts/guard.test.ts). What a project asks for and what the person decided come from
// the core (guardProjects()); terminals carry the label finch.guard = on:<id> | off:<id> |
// pending:<id> | error:<id> and, when guarded, `guard` (its mark).

export const LABEL = "finch.guard";
export const TAMPERED = "finch.guard.tampered";

export const leaf = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || String(p ?? "");
export const short = (hash) => String(hash ?? "").replace(/^sha256:/, "").slice(0, 8);

/** Whether `folder` is `root` or inside it. */
export function inProject(folder, root) {
  if (!folder || !root) return false;
  const f = String(folder).replace(/\/+$/, "");
  const r = String(root).replace(/\/+$/, "");
  return f === r || f.startsWith(`${r}/`);
}

/** The same test as the permissions mod: GigaCode (or Qwen Code) in front. */
export function isGigacode(t) {
  const keys = [t?.program?.key, t?.report?.app, t?.foreground?.name, ...(t?.foreground?.argv ?? []), ...(t?.argv ?? [])];
  return keys.some((k) => /(^|\/)(gigacode[\w-]*|gcli|qwen)$/.test(String(k ?? ""))) || /^gigacode/.test(String(t?.program?.key ?? ""));
}

/** The label, split: { state, id } or null. */
export function labelOf(t) {
  const v = t?.labels?.[LABEL];
  if (!v) return null;
  const at = String(v).indexOf(":");
  return at < 0 ? { state: String(v), id: "" } : { state: String(v).slice(0, at), id: String(v).slice(at + 1) };
}

/**
 * GigaCode running in a guarded project's folder without that project's guard (started
 * elsewhere, then `cd`): the project, or null.
 */
export function unguarded(t, projects) {
  if (!isGigacode(t)) return null;
  const folder = t?.foreground?.cwd || t?.cwd;
  const p = (projects ?? []).find((x) => x.state === "on" && inProject(folder, x.root));
  if (!p) return null;
  const l = labelOf(t);
  return l?.state === "on" && l.id === p.id ? null : p;
}

/**
 * The shield a terminal shows: "on" (green), "off" (grey: undecided or turned off),
 * "red" (off where the project requires it, or GigaCode without its guard), "error"
 * (yellow: it couldn't be given), or null (no project with a guard).
 */
export function shield(t, projects) {
  if (unguarded(t, projects)) return "red";
  const l = labelOf(t);
  if (!l) return null;
  const p = (projects ?? []).find((x) => x.id === l.id && (inProject(t?.cwd, x.root) || inProject(t?.foreground?.cwd, x.root)))
    ?? (projects ?? []).find((x) => x.id === l.id);
  if (l.state === "on") return p?.state === "off" && p.required ? "red" : "on";
  if (l.state === "error") return "error";
  if (l.state === "off" && p?.required) return "red";
  // A project turned on since this terminal started: it runs without the guard.
  if (p?.state === "on") return p.required ? "red" : "off";
  return "off";
}

const RANK = { red: 4, error: 3, off: 2, on: 1 };
/** The most urgent of several shields (a tab with several terminals). */
export function worst(list) {
  return (list ?? []).filter(Boolean).sort((a, b) => (RANK[b] ?? 0) - (RANK[a] ?? 0))[0] ?? null;
}

/** Shields by terminal address, for the tab bars (shared "finch.guard.shields"). */
export function shields(terminals, projects) {
  const out = {};
  for (const t of terminals ?? []) {
    const s = shield(t, projects);
    if (s) out[t.address] = s;
  }
  return out;
}

/**
 * The cards to show, most urgent first. `seen`: what the person already dealt with —
 * { "ask:<root>": true, "changed:<root>:<hash>": true, "error:<root>:<text>": true,
 *   "tampered:<address>": <ms>, "unguarded:<address>": true }.
 */
export function cards(projects, terminals, seen = {}) {
  const out = [];
  const list = projects ?? [];
  const terms = terminals ?? [];
  for (const t of terms) {
    const p = unguarded(t, list);
    if (p && !seen[`unguarded:${t.address}`]) out.push({ kind: "unguarded", key: `unguarded:${t.address}`, root: p.root, project: p, terminal: t.address });
  }
  for (const t of terms) {
    const at = Number(t?.labels?.[TAMPERED] ?? 0);
    const id = labelOf(t)?.id;
    if (at && (seen[`tampered:${id}`] ?? 0) < at && !out.some((c) => c.kind === "tampered" && c.id === id)) {
      const p = list.find((x) => x.id === id);
      out.push({ kind: "tampered", key: `tampered:${id}`, at, id, root: p?.root, project: p });
    }
  }
  for (const p of list) {
    const opened = terms.some((t) => inProject(t?.foreground?.cwd || t?.cwd, p.root) || inProject(t?.cwd, p.root));
    const error = p.error || (p.state !== "off" ? p.manifest_error : null);
    if (error && opened && !seen[`error:${p.root}:${error}`]) {
      out.push({ kind: "error", key: `error:${p.root}:${error}`, root: p.root, project: p, error });
    } else if (p.state === "on" && p.changed && p.current && !seen[`changed:${p.root}:${p.current}`]) {
      out.push({ kind: "changed", key: `changed:${p.root}:${p.current}`, root: p.root, project: p });
    } else if (p.state === "pending" && opened && !p.manifest_error && !seen[`ask:${p.root}`]) {
      out.push({ kind: "ask", key: `ask:${p.root}`, root: p.root, project: p });
    }
  }
  return out;
}

const name = (p) => p?.title || p?.id || leaf(p?.root);

/** A card's words (English; the app translates them). */
export function cardText(card) {
  const p = card.project;
  switch (card.kind) {
    case "ask": {
      const hooks = Number(p?.hooks ?? 0);
      return {
        title: `${leaf(p?.root)} asks to turn on its guard`,
        body: [`${name(p)}: ${hooks} GigaCode hook${hooks === 1 ? "" : "s"}`, p?.description].filter(Boolean).join(". "),
      };
    }
    case "changed":
      return {
        title: `The ${leaf(p?.root)} guard has a new version`,
        body: `New sessions still start with the approved ${short(p?.approved)}. In the project now: ${short(p?.current)}.`,
      };
    case "unguarded":
      return {
        title: `GigaCode in ${leaf(p?.root)} runs without its guard`,
        body: "It was started outside the project. Restart it under the guard: its session continues.",
      };
    case "tampered":
      return {
        title: `The ${card.id} guard was changed outside Finch`,
        body: "Finch put the approved settings back. Something on this computer tried to change them.",
      };
    case "error":
      return { title: `The ${leaf(p?.root)} guard can't be given`, body: String(card.error ?? "") };
    default:
      return { title: "", body: "" };
  }
}

/** A project's state in the panel: [word, color key]. */
export function stateText(p) {
  if (p.error) return ["can't be given", "error"];
  if (p.state === "on") return p.changed ? ["guarding · new version", "on"] : ["guarding", "on"];
  if (p.state === "off") return p.required ? ["turned off (the project requires it)", "red"] : ["turned off", "off"];
  if (p.state === "gone") return ["no manifest any more", "off"];
  return ["not decided", "off"];
}

/** The command that restarts GigaCode in the project, continuing its latest session. */
export function restartArgv(run) {
  const base = Array.isArray(run) && run.length ? run : ["gigacode"];
  return [...base, "--continue"];
}
