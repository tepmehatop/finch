import { expect, test } from "bun:test";
import { covers, decide, patternFor, readDialog } from "../defaults/mods/permissions/rules.js";

const v029 = `  > ASK please
  ? Запуск команды python3 tools/sync.py --all (sync cases) ←
     ⚠ Auto Mode couldn't classify this action. Review it manually.
     python3 tools/sync.py --all
   Разрешить выполнение: 'python3'?
   › 1. Да, разрешить один раз
     2. Всегда разрешать run 'python3 *' commands в этом проекте
     3. Всегда разрешать run 'python3 *' commands для этого пользователя
     4. Нет, предложить изменения (esc)
  ⠏ Ожидание подтверждения от пользователя...`;

const v015 = `│ ?  Shell git branch -a (list branches) ←                     │
│                                                              │
│   git branch -a                                              │
│                                                              │
│ Allow execution of: 'git'?                                   │
│                                                              │
│ ● 1. Yes, allow once                                         │
│   2. Always allow run 'git *' commands in this project       │
│   3. Always allow run 'git *' commands for this user         │
│   4. No, suggest changes (esc)                               │`;

test("GigaCode's permission dialog is read in both versions and languages", () => {
  const a = readDialog(v029)!;
  expect([a.tool, a.command, a.roots]).toEqual(["shell", "python3 tools/sync.py --all", ["python3"]]);
  expect(a.options.map((o) => o.kind)).toEqual(["once", "project", "user", "no"]);
  expect(a.selected).toBe(1);
  const b = readDialog(v015)!;
  expect([b.tool, b.command, b.roots]).toEqual(["shell", "git branch -a", ["git"]]);
  expect(b.options.map((o) => o.n)).toEqual([1, 2, 3, 4]);
  expect(readDialog("✦ Готово.\n> ")).toBeNull();
  // A narrow terminal wraps the warning; the command still comes from the header.
  const narrow = readDialog(`  ? Запуск команды echo hello > out.txt (write a file) ←\n     ⚠ Auto Mode couldn't classify this action (Classifier stage 1\n     unavailable). Review it manually.\n     echo hello > out.txt\n   Разрешить выполнение: 'echo'?\n   › 1. Да, разрешить один раз\n     2. Нет, предложить изменения (esc)`)!;
  expect(narrow.command).toBe("echo hello > out.txt");
  // Half drawn (no header yet): nothing to answer.
  expect(readDialog("█\n   › 1. Да, разрешить один раз\n     2. Нет (esc)")).toBeNull();
});

test("an edit is asked about as an edit", () => {
  const d = readDialog(`  ? Edit src/app.ts ←\n   Применить это изменение?\n   › 1. Да, разрешить один раз\n     2. Нет (esc)`)!;
  expect([d.tool, d.command]).toEqual(["edit", "src/app.ts"]);
});

test("rules: the project's first, a refusal beats a permission, * is everything", () => {
  const d = readDialog(v029)!;
  expect(covers("python3 *", d.command)).toBe(true);
  expect(covers("git *", d.command)).toBe(false);
  expect(covers("*", "anything")).toBe(true);
  const rules = [
    { id: "1", scope: "all", tool: "shell", pattern: "python3 *", decision: "allow" },
    { id: "2", scope: "project", project: "/p", tool: "shell", pattern: "python3 tools/*", decision: "deny" },
  ];
  expect(decide(rules, d, "/p")?.id).toBe("2");
  expect(decide(rules, d, "/other")?.id).toBe("1");
  expect(decide([{ id: "3", scope: "all", tool: "*", pattern: "*", decision: "allow" }], d, "/x")?.id).toBe("3");
  expect(decide([], d, "/p")).toBeNull();
  expect(patternFor(d, d.options[1])).toBe("python3 *");
});
