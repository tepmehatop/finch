import { expect, test } from "bun:test";
import { appKind, decide, launch, modeOf, textual } from "../defaults/mods/file-links/open.js";

const giga = "/Applications/GIGA IDE 2026.1.app";
const link = (path: string, line?: number, column?: number) => ({ kind: "file", raw: path, path, line, column });

test("an unknown or missing mode is the system's", () => {
  expect(modeOf(undefined)).toBe("system");
  expect(modeOf("weird")).toBe("system");
  expect(modeOf("finch")).toBe("finch");
  expect(modeOf("app")).toBe("app");
});

test("apps are told apart by name", () => {
  expect(appKind(giga)).toBe("jetbrains");
  expect(appKind("/opt/gigaide/bin/idea.sh")).toBe("jetbrains");
  expect(appKind("/Applications/IntelliJ IDEA.app")).toBe("jetbrains");
  expect(appKind("/Applications/Visual Studio Code.app")).toBe("vscode");
  expect(appKind("/usr/bin/code")).toBe("vscode");
  expect(appKind("/Applications/Obsidian.app")).toBe("other");
  expect(appKind("/Applications/Xcode.app")).toBe("other");
});

test("a JetBrains bundle on macOS opens through open -na, at the line", () => {
  expect(launch(giga, "/p/a.ts", 12, 5, "macos")).toEqual({ cmd: "open", args: ["-na", giga, "--args", "--line", "12", "--column", "5", "/p/a.ts"] });
  expect(launch(giga, "/p/a.ts", undefined, undefined, "macos")).toEqual({ cmd: "open", args: ["-na", giga, "--args", "/p/a.ts"] });
});

test("a Linux launcher is run itself with the line", () => {
  expect(launch("/opt/gigaide/bin/idea.sh", "/p/a.ts", 7, undefined, "linux")).toEqual({ cmd: "/opt/gigaide/bin/idea.sh", args: ["--line", "7", "/p/a.ts"] });
  expect(launch("/usr/bin/code", "/p/a.ts", 7, 2, "linux")).toEqual({ cmd: "/usr/bin/code", args: ["-g", "/p/a.ts:7:2"] });
  expect(launch("/usr/bin/gedit", "/p/a.ts", 7, 2, "linux")).toEqual({ cmd: "/usr/bin/gedit", args: ["/p/a.ts"] });
  expect(launch("/Applications/Obsidian.app", "/p/a.md", 3, 1, "macos")).toEqual({ cmd: "open", args: ["-a", "/Applications/Obsidian.app", "/p/a.md"] });
});

test("binary files stay with the system in a Finch tab", () => {
  expect(textual("/p/README.md")).toBe(true);
  expect(textual("/p/Makefile")).toBe(true);
  expect(textual("/p/.env")).toBe(true);
  expect(textual("/p/shot.PNG")).toBe(false);
  expect(textual("/p/report.pdf")).toBe(false);
});

test("the decision follows the mode", () => {
  const source = { space: "s2" };
  expect(decide({ mode: "system", link: link("/p/a.md"), source })).toBe("pass");
  expect(decide({ mode: "finch", link: link("/p/a.md"), source })).toEqual({ tab: { mod: "file-tab", props: { file: "/p/a.md" }, name: "a.md", space: "s2" } });
  expect(decide({ mode: "finch", link: link("/p/a.png"), source })).toBe("pass");
  expect(decide({ mode: "finch", link: link("/p"), source, isDir: true })).toBe("pass");
  expect(decide({ mode: "app", app: "", link: link("/p/a.ts"), source })).toBe("pass");
  expect(decide({ mode: "app", app: giga, link: link("/p/a.ts", 9), source, platform: "macos" })).toEqual({ run: { cmd: "open", args: ["-na", giga, "--args", "--line", "9", "/p/a.ts"] } });
  // Remote or unresolved paths, and URLs, go to the system.
  expect(decide({ mode: "finch", link: { kind: "file", raw: "x", path: null }, source })).toBe("pass");
  expect(decide({ mode: "app", app: giga, link: { kind: "url", raw: "https://x", url: "https://x" }, source })).toBe("pass");
});
