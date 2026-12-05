// Finch (beta): workflows. A workflow is a YAML file of steps run in order, in the shown
// project (its own `.finch/workflows/*.yaml`, or Finch's templates here in templates/):
//   prompt: a task for GigaCode (in this project, or `project:` another one open in Finch)
//   until:  a command run until it passes (tests); each failure goes to the agent to fix, `max` tries
//   run:    a command run once
//   ask:    your decision: Accept goes on, Send back gives the agent your remark and asks again
// {input} is what you type when starting, {run} the run's folder (.finch/runs/<id>) where
// steps leave files for each other. Each agent step is an ordinary GigaCode session in a tab:
// open it, talk to it. Two roles: the runner (props.role "runner", an invisible float of the
// PA-Advanced Beta layout) drives every project's runs all the time; this screen shows them
// and takes your decisions. Runs live in shared state "flows.runs" ({project: runs}).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { agents, appHome, checking, exec, hc, knownAgents, notify, props, readYaml, recentFiles, run, setShared, shared, spaces, terminals, theme, writeTextFile } from "finch";

const key = (folder) => folder.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
const leaf = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop();
const kindOf = (s) => (s.prompt ? "prompt" : s.until ? "until" : s.run ? "run" : s.ask ? "ask" : "?");
const fill = (text, r) => String(text ?? "").replaceAll("{input}", r.input ?? "").replaceAll("{run}", r.dir ?? "");
const isGigacode = (a) => Boolean(a?.key) && (a.key === "gigacode" || a.key.startsWith("gigacode-"));
const RUNS = "flows.runs";
const allRuns = () => (shared(RUNS) && typeof shared(RUNS) === "object" ? shared(RUNS) : {});
const STEP_DONE = (id) => `Когда шаг готов, сообщи одной командой: hc label $HC_TERMINAL_ID finch.step=${id}`;

const MAX_FLOWS = 24;

export default class Flows extends View {
  init(_props, cx) {
    this.folder = null;
    this.flows = [];
    this.chosen = null; // run id shown
    // Input fields, made here (never in render): one per listed workflow, in list order.
    this.inputs = Array.from({ length: MAX_FLOWS }, () => InputState.new({ value: "", placeholder: "Input" }));
    this.remark = InputState.new({ value: "", placeholder: "What to change (for Send back)" });
    this.runner = props()?.role === "runner";
    if (checking()) return;
    if (this.runner) {
      cx.timer.every(2000, (cx) => { if (this.busy) return; this.busy = true; cx.spawn(async (cx) => { try { await this.drive(); } finally { this.busy = false; } }); });
      return;
    }
    // The screen: follows the shown project and lists its workflows.
    cx.timer.every(2000, (cx) => cx.spawn(async (cx) => { const f = await this.project(); if (f !== this.folder) { if (f) await this.load(f); else this.folder = null; cx.notify(); } }));
    cx.spawn(async (cx) => { const f = await this.project(); if (f) { await this.load(f); cx.notify(); } });
  }

  get runs() { return this.folder ? (allRuns()[key(this.folder)] ?? []) : []; }

  // Writes one project's runs (the runner and the screen both do; the newest write wins).
  put(folder, runs) {
    setShared(RUNS, { ...allRuns(), [key(folder)]: runs.slice(-30) });
  }

  async project() {
    const s = spaces().find((x) => x.active);
    if (!s || s.machine) return null;
    const t = terminals().find((x) => s.tabs.some((tab) => x.labels?.["finch.tab"] === tab.id));
    const folder = t?.foreground?.cwd || t?.cwd || s.folder;
    if (!folder) return null;
    this.tops ??= {};
    if (!this.tops[folder]) {
      let top = folder;
      try { const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, timeout: 5000 }); if (r.code === 0 && r.stdout.trim()) top = r.stdout.trim(); } catch {}
      this.tops[folder] = top;
    }
    return this.tops[folder];
  }

  async load(folder) {
    this.folder = folder;
    this.flows = [];
    for (const [dir, source] of [[`${folder}/.finch/workflows`, "project"], [`${appHome()}/mods/flows/templates`, "template"]]) {
      for (const f of recentFiles(dir, ".yaml", 0, 50)) {
        try { const y = readYaml(f.path); if (y?.steps?.length) this.flows.push({ file: f.path, source, name: y.name ?? leaf(f.path), input: y.input ?? "", steps: y.steps }); }
        catch (e) { this.flows.push({ file: f.path, source, name: leaf(f.path), error: String(e) }); }
      }
    }
  }

  async start(flow, cx) {
    const input = this.inputs[this.flows.indexOf(flow)]?.value().trim() ?? "";
    const id = `${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}-${Math.random().toString(36).slice(2, 5)}`;
    const dir = `${this.folder}/.finch/runs/${id}`;
    await exec("mkdir", ["-p", dir]).catch(() => null);
    await writeTextFile(`${this.folder}/.finch/runs/.gitignore`, "*\n", null).catch(() => null);
    const r = { id, name: flow.name, file: flow.file, input, dir, folder: this.folder, at: 0, state: "running", started: Date.now(), sessions: {},
      steps: flow.steps.map((s, i) => ({ ...s, id: s.id ?? `step${i + 1}`, kind: kindOf(s), state: "waiting", tries: 0 })) };
    this.put(this.folder, [...this.runs, r]);
    this.chosen = id;
    cx.notify();
  }

  // ── the runner: one step at a time per run ──

  // The runner: every project's running runs, a step at a time each.
  async drive() {
    for (const [k, list] of Object.entries(allRuns())) {
      let changed = false;
      const runs = list.map((r) => ({ ...r, steps: r.steps.map((st) => ({ ...st })) }));
      for (const r of runs.filter((x) => x.state === "running")) {
        this.folder = r.folder;
        changed = (await this.advance(r)) || changed;
      }
      if (changed) {
        // Decisions taken on the screen meanwhile win over this tick's copy of those runs.
        const now = allRuns()[k] ?? [];
        const merged = runs.map((r) => { const n = now.find((x) => x.id === r.id); return n && (n.state !== "running" || n.at !== r.at && n.decided > (r.decided ?? 0)) ? n : r; });
        setShared(RUNS, { ...allRuns(), [k]: [...merged, ...now.filter((n) => !runs.some((r) => r.id === n.id))] });
      }
    }
  }

  // The session of `project` for run `r`: found by its marker, else started.
  async session(r, project, first) {
    const marker = `FINCH_RUN=${r.id}-${key(project || "here")}`;
    const t = terminals().find((x) => x.state === "live" && [...(x.argv ?? []), ...(x.foreground?.argv ?? [])].some((a) => String(a).includes(marker)));
    if (t) return { address: t.address, started: false };
    if (r.sessions[project || "here"]?.starting && Date.now() - r.sessions[project || "here"].starting < 30000) return null;
    let giga = null;
    try { giga = (await knownAgents({ on: null })).find((a) => a.installed && isGigacode(a)); } catch {}
    if (!giga) { r.state = "failed"; r.error = "GigaCode isn't installed here"; return null; }
    // Another project by its name; this one by the run's folder (the runner works in the background).
    const same = (a, b) => String(a ?? "").replace(/^\/private/, "").replace(/\/+$/, "") === String(b ?? "").replace(/^\/private/, "").replace(/\/+$/, "");
    const space = project ? spaces().find((s) => s.name === project || leaf(s.folder) === project)
      : spaces().find((s) => same(s.folder, r.folder) || s.tabs.some((tab) => terminals().some((t) => t.labels?.["finch.tab"] === tab.id && same(t.foreground?.cwd || t.cwd, r.folder)))) ?? spaces().find((s) => s.active);
    if (project && !space) { r.state = "failed"; r.error = `Project ${project} isn't open in Finch: open it and run again`; return null; }
    run("tab.new", { space: space.id, ...(project ? {} : { folder: this.folder }), name: `${r.name}`.slice(0, 30), argv: ["env", marker, ...giga.run], task: first });
    r.sessions[project || "here"] = { starting: Date.now() };
    return { address: null, started: true };
  }

  async advance(r) {
    const s = r.steps[r.at];
    if (!s) { r.state = "done"; r.finished = Date.now(); notify({ title: `Workflow finished: ${r.name}`, level: "info" }); return true; }
    if (s.kind === "prompt") return this.agentStep(r, s, `${fill(s.prompt, r)}\n\n${STEP_DONE(s.id)}`);
    if (s.kind === "ask") { if (s.state !== "ask") { s.state = "ask"; return true; } return false; }
    if (s.kind === "run" || s.kind === "until") return this.commandStep(r, s);
    r.state = "failed"; r.error = `Step ${s.id}: unknown kind`;
    return true;
  }

  // Sends the step to its session (starting it with this as the first message) and waits for
  // the agent's "finch.step=<id>" label, or for it to stop working after it worked.
  async agentStep(r, s, text) {
    const project = s.project ?? r.lastProject ?? "";
    if (s.state === "waiting") {
      const got = await this.session(r, s.project ?? "", text);
      // No session (yet): starting, or the run failed (no GigaCode, project not open) and must say so.
      if (!got) return r.state !== "running";
      s.state = "sent"; s.sent = Date.now(); s.project = s.project ?? ""; r.lastProject = s.project;
      // The step is done once the session's turn count passes this (a new session starts at 0).
      if (got.started) { s.address = null; s.turn0 = 0; return true; }
      s.address = got.address;
      s.turn0 = terminals().find((x) => x.address === got.address)?.turn ?? 0;
      await hc(["label", got.address, "finch.step="]).catch(() => null);
      const sent = await hc(["send", got.address, text]).catch(() => null);
      if (sent?.code !== 0) { s.state = "waiting"; s.note = "the session is busy with a question; waiting"; }
      return true;
    }
    if (!s.address) {
      const marker = `FINCH_RUN=${r.id}-${key(project || "here")}`;
      const t = terminals().find((x) => x.state === "live" && [...(x.argv ?? []), ...(x.foreground?.argv ?? [])].some((a) => String(a).includes(marker)));
      if (!t) return false;
      s.address = t.address;
    }
    const t = terminals().find((x) => x.address === s.address);
    if (!t || t.state !== "live") { r.state = "failed"; r.error = `The session of step ${s.id} was closed`; return true; }
    const a = agents().find((x) => x.address === s.address);
    if (a?.status === "working") s.worked = true;
    const label = t.labels?.["finch.step"];
    const idle = a && a.status !== "working" && a.status !== "blocked";
    const quiet = idle && (s.worked || (t.turn ?? 0) > (s.turn0 ?? 0));
    if (label === s.id || quiet) {
      s.state = "done"; s.finished = Date.now(); r.lastAgent = s.address; r.at++;
      return true;
    }
    const note = a?.status === "blocked" ? "the agent asks you something" : "";
    if (note !== (s.note ?? "")) { s.note = note; return true; }
    return false;
  }

  async commandStep(r, s) {
    if (s.state === "fixing") {
      // The agent is fixing a failure: wait until it has worked and stopped, then run again.
      const a = agents().find((x) => x.address === s.fixer);
      const ft = terminals().find((x) => x.address === s.fixer);
      if (a?.status === "working") s.worked = true;
      const idle = a && a.status !== "working" && a.status !== "blocked";
      if (!(idle && (s.worked || (ft?.turn ?? 0) > (s.fixTurn0 ?? 0)))) return false;
      s.state = "waiting"; s.worked = false;
    }
    if (s.state === "running") return false;
    s.state = "running";
    const cmd = fill(s.until ?? s.run, r);
    const res = await exec("sh", ["-c", cmd], { cwd: this.folder, timeout: 600000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
    s.tries++;
    if (res.code === 0) { s.state = "done"; s.note = s.until ? `passed on try ${s.tries}` : ""; r.at++; return true; }
    const tail = `${res.stdout}\n${res.stderr}`.trim().split("\n").slice(-60).join("\n");
    if (s.kind === "run" || s.tries >= (Number(s.max) || 3) || !r.lastAgent) {
      s.state = "failed"; r.state = "failed"; r.error = `${cmd} failed${s.kind === "until" ? ` after ${s.tries} tries` : ""}`;
      await writeTextFile(`${r.dir}/${s.id}.log`, tail, null).catch(() => null);
      return true;
    }
    s.fixTurn0 = terminals().find((x) => x.address === r.lastAgent)?.turn ?? 0;
    const sent = await hc(["send", r.lastAgent, `Команда \`${cmd}\` не прошла (попытка ${s.tries} из ${Number(s.max) || 3}):\n\`\`\`\n${tail}\n\`\`\`\nИсправь, чтобы она прошла.`]).catch(() => null);
    s.state = sent?.code === 0 ? "fixing" : "waiting"; s.fixer = r.lastAgent; s.worked = false; s.note = `failed, try ${s.tries}: sent to the agent`;
    return true;
  }

  async decide(run0, accept, cx) {
    const r = { ...run0, steps: run0.steps.map((st) => ({ ...st })) };
    const s = r.steps[r.at];
    if (!s || s.kind !== "ask") return;
    if (accept) { s.state = "done"; r.at++; }
    else {
      const text = this.remark.value().trim();
      if (!text || !r.lastAgent) return notify({ title: "Write what to change first", level: "error" });
      const turn0 = terminals().find((x) => x.address === r.lastAgent)?.turn ?? 0;
      await hc(["send", r.lastAgent, `Замечание к шагу: ${text}\nИсправь. ${STEP_DONE(s.id)}`]).catch(() => null);
      this.remark.set_value("");
      // Back to the agent: a hidden step waits for it, then the question comes again.
      r.steps.splice(r.at, 0, { id: `${s.id}-fix${(s.backs = (s.backs ?? 0) + 1)}`, kind: "prompt", state: "sent", address: r.lastAgent, sent: Date.now(), prompt: text, note: "your remark", turn0: turn0 });
      s.state = "waiting";
    }
    r.decided = Date.now();
    this.put(this.folder, this.runs.map((x) => (x.id === r.id ? r : x)));
    cx.notify();
  }

  async stop(run0, cx) {
    const r = { ...run0 };
    r.state = "stopped"; r.finished = Date.now(); r.decided = Date.now();
    this.put(this.folder, this.runs.map((x) => (x.id === r.id ? r : x)));
    cx.notify();
  }

  // ── drawing ──

  stepRow(t, r, s, i) {
    const now = i === r.at && r.state === "running";
    const mark = s.state === "done" ? ["✓", t.done] : s.state === "failed" ? ["✕", t.blocked] : s.state === "ask" ? ["?", t.blocked] : now ? ["↻", t.working] : [String(i + 1), t.dim];
    const what = s.kind === "prompt" ? fill(s.prompt, r).split("\n")[0] : s.kind === "ask" ? fill(s.ask, r) : `$ ${fill(s.until ?? s.run, r)}`;
    return h_flex().id(`step-${r.id}-${i}`).gap(10).items_start().p(8).rounded(7).border_1().bg(t.background)
      .border_color(s.state === "ask" ? t.blocked : now ? t.working : t.border)
      .child(div().size(20).flex_none().rounded(10).flex().items_center().justify_center().text_size(11).text_color(s.state === "waiting" && !now ? t.dim : "#000000").bg(s.state === "waiting" && !now ? t.hover : mark[1]).child(mark[0]))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(12.5).text_color(t.foreground).truncate().child(what))
        .child(div().text_size(11).text_color(t.dim).child([s.kind === "prompt" ? (s.project ? `agent → ${s.project}` : "agent") : s.kind === "until" ? `until it passes, max ${Number(s.max) || 3}` : s.kind, s.note].filter(Boolean).join(" · "))))
      .when(Boolean(s.address), (el) => el.child(div().id(`step-open-${r.id}-${i}`).flex_none().text_size(11.5).text_color(t.muted).cursor_pointer().on_click(() => run("agent.focus", { terminal: s.address })).child("Open")));
  }

  runView(t, r) {
    const s = r.steps[r.at];
    const asking = r.state === "running" && s?.kind === "ask" && s.state === "ask";
    return v_flex().gap(8)
      .child(h_flex().gap(8).items_center()
        .child(div().font_semibold().child(r.name))
        .when(Boolean(r.input), (el) => el.child(div().text_size(12).text_color(t.muted).child(r.input)))
        .child(div().flex_1())
        .child(div().text_size(11.5).text_color(r.state === "failed" ? t.blocked : r.state === "done" ? t.done : t.muted).child(r.state))
        .when(r.state === "running", (el) => el.child(div().id(`run-stop-${r.id}`).px(8).py(2).rounded(5).bg(t.blocked).text_color("#ffffff").text_size(11.5).cursor_pointer().on_click((_e, cx) => this.stop(r, cx)).child("Stop"))))
      .when(Boolean(r.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(r.error)))
      .children(r.steps.map((st, i) => this.stepRow(t, r, st, i)))
      .when(asking, (el) => el.child(v_flex().gap(6).p(8).rounded(7).border_1().border_color(t.blocked)
        .child(div().text_size(12.5).child(fill(s.ask, r)))
        .child(div().h(28).px(7).flex().items_center().rounded(5).border_1().border_color(t.input).child(Input.new(this.remark).flex_1().text_size(12)))
        .child(h_flex().gap(6)
          .child(div().id(`ask-ok-${r.id}`).px(10).py(4).rounded(5).bg(t.solid).text_color(t.solid_foreground).text_size(12).font_semibold().cursor_pointer().on_click((_e, cx) => this.decide(r, true, cx)).child("Accept"))
          .child(div().id(`ask-back-${r.id}`).px(10).py(4).rounded(5).border_1().border_color(t.border).text_size(12).cursor_pointer().on_click((_e, cx) => this.decide(r, false, cx)).child("Send back")))))
      .child(div().text_size(11).text_color(t.dim).child(`Files of this run: ${r.dir}`));
  }

  render() {
    if (this.runner) return div();
    const t = theme();
    if (!this.folder) return v_flex().size_full().bg(t.surface).p(20).child(div().text_color(t.dim).child("Open a project on this computer to run its workflows."));
    const shown = this.runs.find((r) => r.id === this.chosen) ?? [...this.runs].reverse().find((r) => r.state === "running") ?? this.runs.at(-1);
    return h_flex().id("flows").size_full().bg(t.surface).text_color(t.foreground).text_size(13)
      .child(v_flex().id("flows-list").w(330).flex_none().h_full().border_r(1).border_color(t.border).p(12).gap(10).overflow_y_scrollbar()
        .child(div().font_semibold().child("Workflows"))
        .child(div().text_size(11.5).text_color(t.dim).child("Project files in .finch/workflows/*.yaml, then Finch's templates. Copy a template into the project to change it."))
        .children(this.flows.slice(0, MAX_FLOWS).map((f, i) => {
          return v_flex().id(`flow-${i}`).gap(6).p(9).rounded(7).border_1().border_color(t.border).bg(t.background)
            .child(h_flex().gap(6).items_center().child(div().flex_1().min_w(0).truncate().font_semibold().child(f.name))
              .child(div().text_size(10.5).text_color(t.dim).child(f.source === "project" ? "project" : "template")))
            .when(Boolean(f.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(f.error)))
            .when(!f.error, (el) => el
              .child(div().text_size(11.5).text_color(t.dim).child(f.steps.map((s) => kindOf(s) === "prompt" ? "agent" : kindOf(s) === "until" ? "until green" : kindOf(s)).join(" → ")))
              .when(Boolean(f.input), (el) => el.child(div().text_size(11).text_color(t.muted).child(String(f.input))))
              .child(h_flex().gap(6).items_center()
                .child(div().flex_1().min_w(0).h(28).px(7).flex().items_center().rounded(5).border_1().border_color(t.input).child(Input.new(this.inputs[i]).flex_1().text_size(12)))
                .child(div().id(`flow-run-${i}`).flex_none().px(10).py(4).rounded(5).bg(t.solid).text_color(t.solid_foreground).text_size(12).font_semibold().cursor_pointer().on_click((_e, cx) => this.start(f, cx)).child("Run ▸")))
              .when(f.source === "template", (el) => el.child(div().id(`flow-copy-${i}`).text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => cx.spawn(async (cx) => {
                  await exec("mkdir", ["-p", `${this.folder}/.finch/workflows`]).catch(() => null);
                  await exec("cp", ["-n", f.file, `${this.folder}/.finch/workflows/`]).catch(() => null);
                  notify({ title: "Copied into .finch/workflows: edit it there", level: "info" });
                  await this.load(this.folder); cx.notify();
                })).child("Copy into the project"))));
        })))
      .child(v_flex().id("flows-runs").flex_1().min_w(0).h_full().p(14).gap(12).overflow_y_scrollbar()
        .child(h_flex().gap(6).flex_wrap().children([...this.runs].reverse().slice(0, 12).map((r) => div().id(`run-${r.id}`).px(8).py(3).rounded(6).text_size(11.5).cursor_pointer()
          .when(r === shown, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(r !== shown, (el) => el.border_1().border_color(t.border).text_color(t.muted))
          .on_click((_e, cx) => { this.chosen = r.id; cx.notify(); })
          .child(`${r.state === "running" ? "↻ " : r.state === "done" ? "✓ " : r.state === "failed" ? "✕ " : ""}${r.name}${r.input ? ` · ${r.input}` : ""}`))))
        .when(!shown, (el) => el.child(div().text_color(t.dim).child("No runs yet. Pick a workflow, type its input, Run.")))
        .when(Boolean(shown), (el) => el.child(this.runView(t, shown))));
  }
}
