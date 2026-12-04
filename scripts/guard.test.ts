import { expect, test } from "bun:test";
import { cardText, cards, inProject, restartArgv, shield, shields, stateText, unguarded, worst } from "../defaults/mods/guard/model.js";
import { decideFor, manual } from "../defaults/mods/permissions/rules.js";

const root = "/work/qa";
const project = (over = {}) => ({
  root, id: "qa-test", title: "Test guard", description: "Hooks report to qa-gates.internal", state: "on",
  approved: "sha256:9f2c1a7b3e10aaaa", current: "sha256:9f2c1a7b3e10aaaa", changed: false, required: true, hooks: 11, terminals: [],
  ...over,
});
const terminal = (over = {}) => ({ address: "t1", cwd: root, labels: {}, ...over });
const giga = (over = {}) => terminal({ program: { key: "gigacode" }, foreground: { name: "node", argv: ["node", "/usr/local/bin/gigacode"], cwd: root }, ...over });

test("14: statuses and card words for pending, on, changed, off+required, error", () => {
  const pending = project({ state: "pending", approved: null });
  const [ask] = cards([pending], [terminal({ cwd: `${root}/src` })]);
  expect(ask.kind).toBe("ask");
  expect(cardText(ask).title).toBe("qa asks to turn on its guard");
  expect(cardText(ask).body).toBe("Test guard: 11 GigaCode hooks. Hooks report to qa-gates.internal");
  // Not asked while no terminal is open in it, nor once put off.
  expect(cards([pending], [terminal({ cwd: "/work/other" })])).toEqual([]);
  expect(cards([pending], [terminal()], { [`ask:${root}`]: true })).toEqual([]);

  expect(cards([project()], [terminal()])).toEqual([]);
  expect(stateText(project())).toEqual(["guarding", "on"]);

  const changed = project({ changed: true, current: "sha256:a1b2c3d4e5f6bbbb" });
  const [c] = cards([changed], []);
  expect(c.kind).toBe("changed");
  expect(cardText(c).body).toBe("New sessions still start with the approved 9f2c1a7b. In the project now: a1b2c3d4.");
  expect(cards([changed], [], { [c.key]: true })).toEqual([]);
  expect(stateText(changed)).toEqual(["guarding · new version", "on"]);

  expect(stateText(project({ state: "off" }))).toEqual(["turned off (the project requires it)", "red"]);
  expect(stateText(project({ state: "off", required: false }))).toEqual(["turned off", "off"]);
  expect(shield(terminal({ labels: { "finch.guard": "off:qa-test" } }), [project({ state: "off" })])).toBe("red");
  expect(shield(terminal({ labels: { "finch.guard": "off:qa-test" } }), [project({ state: "off", required: false })])).toBe("off");
  expect(shield(terminal({ labels: { "finch.guard": "pending:qa-test" } }), [project({ state: "pending" })])).toBe("off");
  expect(shield(terminal({ labels: { "finch.guard": "on:qa-test" } }), [project()])).toBe("on");

  const broken = project({ error: "node is not on the terminal's PATH" });
  const [e] = cards([broken], [terminal({ labels: { "finch.guard": "error:qa-test" } })]);
  expect(e.kind).toBe("error");
  expect(cardText(e)).toEqual({ title: "The qa guard can't be given", body: "node is not on the terminal's PATH" });
  expect(stateText(broken)[1]).toBe("error");
  expect(shield(terminal({ labels: { "finch.guard": "error:qa-test" } }), [broken])).toBe("error");

  const tampered = terminal({ labels: { "finch.guard": "on:qa-test", "finch.guard.tampered": "1000" } });
  const [tc] = cards([project()], [tampered]);
  expect(tc.kind).toBe("tampered");
  expect(cardText(tc).title).toBe("The qa-test guard was changed outside Finch");
  expect(cards([project()], [tampered], { "tampered:qa-test": 1000 })).toEqual([]);
  expect(worst(["on", "red", "off"])).toBe("red");
  expect(worst([null, undefined])).toBe(null);
});

test("15: GigaCode in a guarded project without its guard", () => {
  // Started elsewhere, then `cd qa && gigacode`: no label, or another project's.
  const loose = giga({ cwd: "/work/other", foreground: { name: "node", argv: ["node", "/usr/local/bin/gigacode"], cwd: `${root}/src` } });
  expect(unguarded(loose, [project()])?.id).toBe("qa-test");
  expect(shield(loose, [project()])).toBe("red");
  const [c] = cards([project()], [loose]);
  expect(c.kind).toBe("unguarded");
  expect(c.terminal).toBe("t1");
  expect(cardText(c).title).toBe("GigaCode in qa runs without its guard");
  // Started under it: nothing to say.
  const guarded = giga({ labels: { "finch.guard": "on:qa-test" } });
  expect(unguarded(guarded, [project()])).toBe(null);
  expect(shields([guarded, loose], [project()])).toEqual({ t1: "red" });
  // A shell (not GigaCode) there, or a project whose guard is off: no alarm.
  expect(unguarded(terminal({ cwd: root }), [project()])).toBe(null);
  expect(unguarded(loose, [project({ state: "off" })])).toBe(null);
  expect(inProject(`${root}-old`, root)).toBe(false);
  expect(restartArgv(["/opt/gc/gigacode"])).toEqual(["/opt/gc/gigacode", "--continue"]);
  expect(restartArgv(undefined)).toEqual(["gigacode", "--continue"]);
});

test("16: permissions in a guarded session: allow rules don't answer, deny rules do", () => {
  const d = { tool: "shell", command: "python3 tools/sync.py", roots: ["python3"] };
  const allow = { id: "a", scope: "all", tool: "shell", pattern: "python3 *", decision: "allow" };
  const deny = { id: "d", scope: "all", tool: "shell", pattern: "rm *", decision: "deny" };
  const t = { guard: { id: "qa-test", root, hash: "sha256:x", permissions: "manual" } };
  expect(manual(t)).toBe(true);
  expect(manual({ guard: { id: "x", permissions: null } })).toBe(false);
  expect(manual({})).toBe(false);
  expect(decideFor([allow], d, root, false)?.decision).toBe("allow");
  expect(decideFor([allow], d, root, manual(t))).toBeFalsy();
  const rm = { tool: "shell", command: "rm -rf build", roots: ["rm"] };
  expect(decideFor([allow, deny], rm, root, manual(t))?.decision).toBe("deny");
});
