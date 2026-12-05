import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Glob } from "bun";

// Text fields (InputState / TextareaState) need a live host call: made in render, the view
// shows "This view could not be re-rendered" (Workflows did, 0.9.0-beta.1). Each `.new(`
// must sit in a method that isn't a render: init, a constructor, an event handler.
const root = `${import.meta.dir}/../defaults`;
const files = [...new Glob("{mods,frame}/**/*.js").scanSync(root)];

function enclosing(lines: string[], at: number): string {
  for (let j = at; j >= 0; j--) {
    const m = lines[j].match(/^ {2}(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{/) ?? lines[j].match(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/);
    if (m) return m[1];
  }
  return "?";
}

function creations(file: string) {
  const lines = readFileSync(`${root}/${file}`, "utf8").split("\n");
  return lines.flatMap((l, i) => (/\b(InputState|TextareaState)\.new\(/.test(l) ? [{ file, line: i + 1, in: enclosing(lines, i) }] : []));
}

test("no text field is made while rendering", () => {
  const bad = files.flatMap(creations).filter((c) => /^render/.test(c.in));
  expect(bad).toEqual([]);
});

test("the beta mods and the guard make their fields in init only", () => {
  const mine = files.filter((f) => /^mods\/(board|flows|beta-nav|guard)\//.test(f)).flatMap(creations);
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.filter((c) => c.in !== "init")).toEqual([]);
});
