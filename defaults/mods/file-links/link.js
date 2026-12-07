// Finch: file links clicked in a terminal (a GigaCode session's `src/app.ts:12`) open where
// the person chose in Settings › Mods › File links: the system's app (as before), a file
// tab in Finch, or one app such as GigaIDE at the line the link names. URLs and folders
// always go to the system.
import { exec, run, shared, window } from "finch";
import { APP, DETACH, MODE, decide, modeOf } from "./open.js";

const on = () => (shared("finch.mods") ?? {})["file-links"] !== false;

export async function handleLink({ link, source }) {
  if (!on() || link?.kind !== "file" || !link.path) return "pass";
  const mode = modeOf(shared(MODE));
  if (mode === "system") return "pass";
  const app = String(shared(APP) ?? "").trim();
  let isDir = false;
  try { isDir = (await exec("test", ["-d", link.path])).code === 0; } catch {}
  const what = decide({ mode, app, link, source, platform: window()?.platform, isDir });
  if (what === "pass") return "pass";
  if (what.tab) {
    run("tab.new", what.tab);
    return "handled";
  }
  try {
    const r = await exec("sh", ["-c", DETACH, what.run.cmd, ...what.run.args]);
    if (r.code === 0) return "handled";
  } catch {}
  // The app couldn't start: the system still opens the file.
  return "pass";
}
