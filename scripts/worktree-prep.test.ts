import { expect, test } from "bun:test";
import { candidates, copyArgs, parentOf, readConfig, safe, usual, withSetup } from "../defaults/mods/worktree/prep.js";

const listing = [".env", ".env.local", ".gigacode/", "node_modules/", "config/app.local.yml", "data/", "build/", "src/gen/a/b.ts", "src/gen/c.ts", ".DS_Store", "web/node_modules/", ""].join("\n");

test("what git leaves behind: heavy folders out, settings ticked", () => {
  const list = candidates(listing);
  const paths = list.map((c) => c.path);
  expect(paths).not.toContain("node_modules/");
  expect(paths).not.toContain("build/");
  expect(paths).not.toContain("web/node_modules/");
  expect(paths).not.toContain(".DS_Store");
  // Deep files fold into their top folder.
  expect(paths).toContain("src/");
  expect(paths.filter((p) => p === "src/").length).toBe(1);
  const on = list.filter((c) => c.on).map((c) => c.path);
  expect(on.sort()).toEqual([".env", ".env.local", ".gigacode/", "config/app.local.yml"]);
  expect(list.find((c) => c.path === "data/")?.on).toBe(false);
  expect(list.find((c) => c.path === "data/")?.dir).toBe(true);
  expect(usual("application-local.yml")).toBe(true);
  expect(usual("README.md")).toBe(false);
});

test("the project's choice wins, and is offered even when git didn't list it", () => {
  const list = candidates(listing, ["data", "secrets/key.pem"]);
  expect(list.filter((c) => c.on).map((c) => c.path).sort()).toEqual(["data/", "secrets/key.pem"]);
  expect(list.find((c) => c.path === ".env")?.on).toBe(false);
});

test(".finch/worktree.json, and only paths inside the checkout", () => {
  expect(readConfig('{"copy": [".env", "../x", "/etc/passwd", "data/"], "setup": "npm ci"}')).toEqual({ copy: [".env", "data/"], setup: "npm ci" });
  expect(readConfig("not json")).toBe(null);
  expect(readConfig(null)).toBe(null);
  expect(safe("a/../b")).toBe(false);
  expect(safe("C:/x")).toBe(false);
});

test("copying and the setup command", () => {
  expect(copyArgs("/repo", "/wt/b", "data/")).toEqual(["-Rp", "/repo/data", "/wt/b/data"]);
  expect(parentOf("/wt/b", "config/app.local.yml")).toBe("/wt/b/config");
  expect(parentOf("/wt/b", ".env")).toBe(null);
  expect(withSetup(["gigacode"], "")).toEqual(["gigacode"]);
  expect(withSetup(["gigacode", "--resume", "x"], "npm ci")).toEqual(["sh", "-c", 'npm ci; exec "$@"', "sh", "gigacode", "--resume", "x"]);
  expect(withSetup(undefined, "npm ci")).toEqual(["sh", "-c", 'npm ci; exec "${SHELL:-sh}"']);
});
