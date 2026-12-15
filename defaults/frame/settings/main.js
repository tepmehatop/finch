// App-owned settings mod. Writes changes immediately; no Save step.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, Popup } from "gpui-base";
import { hc, sessionLogStatus, run, terminals, theme, themes, fonts, updates, telemetry, settings, layouts, shared, appHome, readTextFile, writeTextFile, playSound, props, closeOverlay, notify, window, finch, setShared, exec, openOverlay } from "finch";

const I = (name) => `frame/settings/${name}.svg`;

// Finch: the closed-network edition has no other machines and sends nothing,
// so it has no Machines or Privacy pages and no feedback button.
const CLOSED = Boolean(finch()?.closed);
const SECTIONS = [
  { id: "look", title: "Look", icon: "palette" },
  ...(window()?.platform === "macos" ? [{ id: "keyboard", title: "Keyboard", icon: "keyboard" }] : []),
  ...(CLOSED ? [] : [{ id: "machines", title: "Machines", icon: "server" }]),
  { id: "alerts", title: "Alerts", icon: "bell" },
  // Finch: no self-updates and no usage data, so About replaces Updates and Privacy.
  { id: "mods", title: "Mods", icon: "puzzle" },
  { id: "diagnostics", title: "Diagnostics", icon: "shield" },
  { id: "about", title: "About", icon: "info" },
];

// Finch: the community mods and layouts that ship with the app (scripts/finch-vendor-mods.py).
// Each is on unless turned off here; shared("finch.mods") keeps the choice.
const EXTRAS = [
  { id: "better-changes", title: "Better Changes", about: "Git panel in place of Changes: staged and unstaged files, commit and amend, history, side-by-side diff.", on: true },
  { id: "better-files", title: "Better Files", about: "File browser in place of Files: filter any file, rendered Markdown, Git marks, hand a file to an agent.", on: true },
  { id: "git-graph", title: "Git graph", about: "Commit graph with branches and tags; checkout and Git actions from it. A button in the tab bar.", on: true },
  { id: "asks", title: "Agent questions", about: "Every question your agents ask, in one panel; answer from there. A button in the tab bar.", on: true },
  { id: "review", title: "Review", about: "The space's changes, line by line: note what should change and send the notes to an agent.", on: true },
  { id: "mcp", title: "MCP servers", about: "MCP servers set up once and written into each agent's config: GigaCode, Qwen Code, Claude Code, Codex.", on: true },
  { id: "jira", title: "Jira", about: "Issues from Jira Server, Data Center or Cloud by a JQL query; one goes to an agent on a new branch.", on: true },
  { id: "prompts", title: "Prompts", about: "Saved prompts to send to an agent or put in the chat, and instructions written into every agent's global instructions file.", on: true },
  { id: "sessions-link", title: "Sessions talk to each other", about: "GigaCode knows the other sessions open in Finch: it finds a session (hc ls) and writes to it (hc send), and says so when the session is closed or not started. Below: only when asked, or on its own. Off: GigaCode is not told.", on: true },
  { id: "permissions", title: "GigaCode permissions", about: "Finch answers GigaCode's \"may I run this?\" by your rules (allow or deny, a command pattern with *, one project or all), so \"always\" holds. Rules and recent questions in More.", on: true },
  { id: "usage", title: "Tokens", about: "Tokens of the focused GigaCode session by model, how long it ran, and the project's other sessions. In More.", on: true },
  { id: "skillsgate", title: "Skills", about: "Agents' skills: what's installed for each tool, turn one on or off.", on: true },
  { id: "space-folders", title: "Space folders", about: "Folders in the spaces list: drag spaces into colored folders.", on: false, select: ["spaces-stack", "space-folders", "spaces"] },
  { id: "retry", title: "Auto-retry", about: "When GigaCode stops on a provider error, send it \"continue\" a minute later; after a usage limit, at its reset time. The number is how many tries in a row. A red Stop button shows before and after each retry.", on: true },
  { id: "file-links", title: "File links in terminals", about: "Where a file path clicked in a terminal or agent session opens (Cmd-click on macOS, Ctrl-click on Linux): the system's app for that kind of file, a tab in Finch, or one app you pick (GigaIDE, IntelliJ IDEA, VS Code) at the line the link names. Web links and folders always go to the system.", on: true },
  { id: "md-editor", title: "Markdown editor", about: "A .md file opens in an editor: code with a toolbar and shortcuts, code and preview side by side, or a preview you edit block by block (a click opens a block's source in place; task boxes tick). Enter continues a list; an outline of the headings; tables lined up; a pasted image goes to assets/ next to the file.", on: true },
  { id: "worktree-setup", title: "Worktree setup", about: "A new worktree gets what git leaves behind in the main checkout (.env, local configs, .gigacode/; you tick which), and a command runs there first (installing dependencies). A project can name both in .finch/worktree.json.", on: true },
  { id: "checklist", title: "Task checklist", about: "For a task of more than five steps GigaCode keeps its plan in .finch/checklist.md and ticks steps as it goes; after its context is compressed it reads the plan again. The tab shows how far it is (9/20); the steps are in More › Long tasks.", on: false },
  { id: "handover", title: "Session handover", about: "When a session's context fills up, GigaCode writes what's done and what's left to .finch/handover/, and a new session goes on from that file in a new tab. The old session stays open.", on: false },
  { id: "core-refresh", title: "Restart an old core after an update", about: "After Finch's files are replaced, the core that keeps the terminals is still the old one until it restarts. Finch restarts it at start: terminals and agents stay.", on: true },
  { id: "better-alerts", title: "System notifications", about: "A macOS or Linux notification when an agent needs you or finishes.", on: true },
  { id: "better-search", title: "Search everything", about: "One search for tabs, agents, spaces, files, commands and agent output.", on: true, open: "better-search", key: "⌥⌘P" },
  { id: "better-config", title: "Mod settings", about: "Every mod's own settings in one dialog.", on: true, open: "better-config", key: "⌥⌘," },
];
// Finch: the context size that starts a handover (shared with mods/longwork), 20K to 1M.
const handoverLimit = () => { const n = Math.round(Number(shared("finch.handover.limit"))); return Number.isFinite(n) && n >= 20000 ? Math.min(n, 1000000) : 80000; };
// Finch: where file links open (shared with mods/file-links).
const linkMode = () => (["finch", "app"].includes(shared("finch.links.files")) ? shared("finch.links.files") : "system");
// Apps that open source files: macOS bundles, Linux IDE launchers and editors on PATH.
const FIND_APPS = `{ for d in /Applications "$HOME/Applications" "$HOME/Applications/JetBrains Toolbox"; do [ -d "$d" ] && ls -d "$d"/*.app; done
  for p in /opt/*/bin/*.sh /opt/*/*/bin/*.sh "$HOME"/*/bin/*.sh "$HOME"/.local/share/JetBrains/Toolbox/apps/*/bin/*.sh "$HOME"/.local/share/JetBrains/Toolbox/apps/*/*/bin/*.sh; do [ -x "$p" ] && echo "$p"; done
  for c in gigaide giga-ide idea code codium cursor subl; do command -v "$c"; done; } 2>/dev/null | grep -iE 'giga|idea|intellij|storm|charm|goland|clion|rider|code|codium|cursor|sublime|subl|zed' | grep -viE 'xcode|/bin/(format|inspect|ltedit|remote-dev-server|jetbrains_client|fsnotifier|repair|restart|game-tools)' | awk '!seen[$0]++'; true`;
const appLabel = (p) => { const parts = String(p).replace(/\/+$/, "").split("/"); const last = parts.pop() ?? ""; return /\.app$/i.test(last) ? last.slice(0, -4) : parts.at(-1) === "bin" && parts.length > 1 ? `${parts.at(-2)} · ${last}` : last; };
// Finch: auto-retry's tries in a row (shared with mods/retry).
const retries = () => Math.min(10, Math.max(1, Math.round(Number(shared("finch.retry.max") ?? 3)) || 3));
const EXTRA_LAYOUTS = [
  { id: "PA-Advanced", title: "PA-Advanced", about: "Projects, worktrees and agent sessions in one tree; files with an editor and Markdown preview; search; Git." },
  { id: "PA-Light", title: "PA-Light", about: "The same, lighter: fewer panels." },
  { id: "estro", title: "Estro", about: "All the Better mods in one window: spaces and agents on the left, files and changes on the right." },
  // Finch: only in a beta build.
  ...(finch()?.beta ? [{ id: "PA-Advanced-Beta", title: "PA-Advanced Beta", about: "PA-Advanced plus Tasks (a board over GigaCode sessions) and Workflows (steps in YAML), switched above the terminals. To try out." }] : []),
];
const LANGUAGES = [
  ["en", "English"],
  ["ru", "Русский"],
];

const LOOKS = { main: "Finch", terminals: "Terminals", win98: "Finch 98", "PA-Advanced": "PA-Advanced", "PA-Advanced-Beta": "PA-Advanced Beta", "PA-Light": "PA-Light", estro: "Estro" };
const APPEARANCES = [
  [null, "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];

// What the app uses when settings.json names no font (settings.rs).
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_UI_FONT = "Geist";

export default class Settings extends View {
  init(_props, cx) {
    const asked = props()?.section;
    this.section = SECTIONS.some((s) => s.id === asked) ? asked : asked === "updates" || asked === "privacy" ? "about" : "look";
    this.picking = null; // "font" | "ui_font" while its list is open
    this.filter = "";
    this.fontInput = InputState.new({ placeholder: "Type to search fonts" });
    this.fontInput.on("change", (_e, cx) => { this.filter = this.fontInput.value(); cx.notify(); });
    this.renameInput = InputState.new();
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.on("change", (_e, cx) => { if (this.machineEdit?.action === "rename") this.machineEdit.name = this.renameInput.value(); cx.notify(); });
    this.renameInput.on("submit", (_e, cx) => {
      const edit = this.machineEdit;
      if (edit?.action === "rename") this.machineAction(edit.machine, "rename", cx, edit.name);
    });
    // Finch: the app file links open in (mods/file-links); saved as it's typed.
    this.linkApp = InputState.new({ value: String(shared("finch.links.app") ?? ""), placeholder: "/Applications/GIGA IDE.app or /opt/gigaide/bin/idea.sh" });
    this.linkApp.on("change", (_e, cx) => { setShared("finch.links.app", this.linkApp.value().trim()); cx.notify(); });
    this.foundApps = null; // null: not looked yet; [] nothing found
    this.person = {};
    this.raw = null;
    this.previews = {}; // layout name -> its "preview" picture
    this.previewsOf = "";
    this.showData = false;
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await this.load();
      if (this.section === "machines") await this.loadMachines();
      cx.notify();
    });
    // After "Check now": follow the look (the answer comes from the app), then
    // "Up to date" for a moment.
    cx.timer.every(300, (cx) => {
      if (!this.asked) return;
      if (updates().checking) this.asked = Date.now();
      else if (Date.now() - this.asked >= 3000) this.asked = null;
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (this.section !== "machines") return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
  }

  file() {
    return `${appHome()}/settings.json`;
  }

  // Each layout file may name a picture of itself (`"preview"` on its root).
  loadPreviews(names, cx) {
    this.previewsOf = names.join("\n");
    cx.spawn(async (cx) => {
      const found = {};
      for (const name of names) {
        try {
          const preview = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}").preview;
          if (typeof preview === "string" && preview) found[name] = preview;
        } catch {}
      }
      this.previews = found;
      cx.notify();
    });
  }

  // `broken`: settings.json doesn't parse (mid-edit), or isn't an object, so
  // nothing may be written over it.
  async load() {
    this.raw = await readTextFile(this.file());
    try {
      const person = this.raw ? JSON.parse(this.raw) : {};
      this.broken = !person || typeof person !== "object" || Array.isArray(person);
      this.person = this.broken ? {} : person;
    } catch {
      this.person = {};
      this.broken = true;
    }
  }

  // Changes settings.json the way an agent would: read, change, write back
  // only if nobody changed it meanwhile (else read again and redo). Says so
  // when it couldn't.
  change(edit, cx) {
    cx.spawn(async (cx) => {
      const failed = await this.save(edit);
      if (failed) notify({ ...failed, level: "error" });
      cx.notify();
    });
  }

  // The toast saying why `edit` wasn't written, or null once it is.
  async save(edit) {
    let error;
    for (let attempt = 0; attempt < 3; attempt++) {
      let next;
      try {
        await this.load();
        if (this.broken) return { title: "settings.json has errors: fix it first" };
        next = JSON.parse(JSON.stringify(this.person));
        edit(next);
      } catch (e) {
        return { title: "Cannot read settings.json", body: String(e?.message ?? e) };
      }
      try {
        await writeTextFile(this.file(), JSON.stringify(next, null, 2) + "\n", this.raw);
        this.person = next;
        return null;
      } catch (e) {
        error = e;
      }
    }
    return { title: "Not saved to settings.json", body: String(error?.message ?? error) };
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Pieces ---------------------------------------------------------------

  heading(t, text) {
    return div().pt(6).pb(8).text_size(12).font_semibold().text_color(t.dim).child(text.toUpperCase());
  }

  // One setting: what it is on the left, the control on the right.
  row(t, title, about, control) {
    return h_flex()
      .w_full()
      .gap(16)
      .py(12)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) => el.child(div().text_size(12.5).line_height("18px").text_color(t.dim).child(about))),
      )
      .child(div().flex_none().child(control));
  }

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(label);
  }

  // − value +
  stepper(t, id, value, onMinus, onPlus) {
    const b = (k, label, f) =>
      div()
        .id(`${id}-${k}`)
        .w(28)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(15)
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(f)
        .child(label);
    return h_flex()
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .overflow_hidden()
      .child(b("minus", "\u2212", onMinus))
      .child(div().w(54).text_size(13).text_color(t.foreground).flex().justify_center().child(value))
      .child(b("plus", "+", onPlus));
  }

  toggle(t, id, on, onClick) {
    return div()
      .id(id)
      .w(36)
      .h(20)
      .rounded(10)
      .p(2)
      .cursor_pointer()
      .bg(on ? t.accent : t.hover)
      .flex()
      .when(on, (el) => el.justify_end())
      .on_click(onClick)
      .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
  }

  // Look -----------------------------------------------------------------

  // A small drawing of each layout, in the theme's colors (as the welcome draws them).
  preview(t, name) {
    const row = () => div().flex().flex_row();
    const col = () => div().flex().flex_col();
    const term = (bg = t.background, edge = t.border) => div().flex_1().rounded(2).bg(bg).border_1().border_color(edge);
    const line = (w, c = t.dim) => div().h(3).w(w).flex_none().rounded(2).bg(c);
    const lines = (n, c) => col().gap(4).p(5).children([...Array(n)].map((_, i) => line(i % 2 ? 22 : 32, c)));
    const frame = (el) => el.size_full().rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.surface);
    if (name === "main")
      return frame(row())
        .child(col().w(42).border_r(1).border_color(t.border).child(lines(4)))
        .child(
          col()
            .flex_1()
            .child(row().h(11).gap(2).p(2).border_b(1).border_color(t.border).child(div().w(20).rounded(2).bg(t.accent)).child(div().w(16).rounded(2).bg(t.raised)).child(div().w(16).rounded(2).bg(t.raised)))
            .child(row().flex_1().p(4).gap(3).child(term()).child(term())),
        );
    if (name === "terminals") {
      const card = () => col().flex_1().rounded(4).border_1().border_color("#2c2f34").bg("#17191c").child(row().h(7).px(3).items_center().border_b(1).border_color("#25282c").child(line(14, "#5d6168")));
      return frame(col())
        .bg("#131619")
        .p(4)
        .gap(4)
        .child(row().h(10).gap(3).p(1).rounded(4).bg("#1d1f22").child(div().w(30).rounded(3).bg("#34373c").border_1().border_color("#4a4d53")).child(div().w(30)))
        .child(row().flex_1().gap(4).child(card()).child(card()));
    }
    // A layout of the person's own: a plain frame.
    return frame(col()).child(row().h(11).border_b(1).border_color(t.border)).child(row().flex_1().p(4).child(term()));
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "PA-Advanced";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    const names = [...layouts()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (names.join("\n") !== this.previewsOf) this.loadPreviews(names, cx);
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(8)
      .children(
        names.map((name) => {
          const on = name === current;
          return v_flex()
            .id(`st-l-${name}`)
            .w(124)
            .gap(6)
            .p(6)
            .rounded(10)
            .border_2()
            .border_color(on ? t.accent : "#00000000")
            .bg(on ? t.raised : "#00000000")
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              run("layout.switch", { name });
              cx.notify();
            })
            .child(
              div()
                .h(62)
                .w_full()
                .overflow_hidden()
                .child(
                  this.previews[name]
                    ? image(this.previews[name]).w_full().h(62).rounded(6).border_1().border_color(t.border)
                    : this.preview(t, name),
                ),
            )
            .child(
              h_flex()
                .gap(5)
                .items_center()
                .child(div().text_size(12.5).text_color(on ? t.foreground : t.muted).child(LOOKS[name] ?? name))
                .when(on, (el) => el.child(svg(I("check")).size(12).text_color(t.accent))),
            );
        }),
      );
  }

  // Finch: settings.json "language"; the window redraws every mod in it.
  languagePicker(t, cx) {
    const now = finch()?.language;
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        LANGUAGES.map(([value, label]) =>
          div()
            .id(`st-lang-${value}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(now === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(now !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) => this.change((p) => (p.language = value), cx))
            .child(label),
        ),
      );
  }

  appearancePicker(t, cx) {
    const now = this.person.appearance ?? null;
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        APPEARANCES.map(([value, label]) =>
          div()
            .id(`st-ap-${label}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(now === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(now !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) =>
              this.change((p) => {
                if (value === null) delete p.appearance;
                else p.appearance = value;
              }, cx),
            )
            .child(label),
        ),
      );
  }

  themePicker(t, light) {
    const s = settings();
    const current = light ? s.theme_light : s.theme_dark;
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(8)
      .children(
        // A theme named like a layout (themes/win98.json) is that layout's own.
        themes()
          .filter((x) => Boolean(x.light) === light && (x.name === shared("layout") || !layouts().includes(x.name)))
          .map(({ name, colors: c }) => {
          const on = name === current;
          const label = name.replace(/-/g, " ");
          const dot = (color) => div().w(8).h(8).rounded(4).bg(color);
          return v_flex()
            .id(`st-t-${name}`)
            .w(124)
            .gap(6)
            .p(6)
            .rounded(10)
            .border_2()
            .border_color(on ? t.accent : "#00000000")
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              run("app.theme", { name });
              cx.notify();
            })
            .child(
              v_flex()
                .h(46)
                .w_full()
                .p(7)
                .gap(6)
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(c.background)
                .child(div().h(4).w(44).rounded(2).bg(c.terminal_foreground))
                .child(h_flex().gap(4).child(dot(c.accent)).child(dot(c.ansi1)).child(dot(c.ansi2)).child(dot(c.ansi3)).child(dot(c.ansi5))),
            )
            .child(
              h_flex()
                .w_full()
                .min_w(0)
                .gap(5)
                .items_center()
                .child(div().min_w(0).truncate().tooltip(label).text_size(12.5).text_color(on ? t.foreground : t.muted).child(label))
                .when(on, (el) => el.child(svg(I("check")).size(12).flex_none().text_color(t.accent))),
            );
        }),
      );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family, def) {
    const open = this.picking === which;
    const trigger = div()
      .id(`st-f-${which}`)
      .w(220)
      .px(12)
      .py(6)
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.picking = open ? null : which;
        this.filter = "";
        this.fontInput.set_value("");
        if (this.picking) this.fontInput.focus();
        else this.handle.focus();
        cx.notify();
      })
      .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(family));
    return Popup.new(`st-fp-${which}`, trigger)
      .when(open, (el) => el.content(this.fontList(t, which, def)));
  }

  fontList(t, which, def) {
    const q = this.filter.toLowerCase();
    const matches = fonts().filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
    const choose = (name, cx) => {
      this.change((p) => {
        if (name === null) delete p[which];
        else p[which] = name;
      }, cx);
      this.picking = null;
      this.handle.focus();
      cx.notify();
    };
    const item = (id, label, family, onClick) =>
      div()
        .id(id)
        .px(10)
        .py(5)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(label));
    return v_flex()
      .id(`st-font-list-${which}`)
      .w(360)
      .on_mouse_down_out((_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.notify();
      })
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      // Let the child's native scroll run before stopping the page's wheel event.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        div()
          .px(12)
          .py(8)
          .border_b(1)
          .border_color(t.border)
          .text_size(13)
          .child(Input.new(this.fontInput).h(28).text_color(t.foreground)),
      )
      .child(
        div()
          .id(`st-fl-${which}`)
          .h(200)
          .p(4)
          .overflow_y_scrollbar()
          .when(!q, (el) => el.child(item(`st-fd-${which}`, `Default (${def})`, def, (_e, cx) => choose(null, cx))))
          .children(matches.map((f, i) => item(`st-fi-${which}-${i}`, f, f, (_e, cx) => choose(f, cx)))),
      );
  }

  look(t, cx) {
    const s = settings();
    const p = this.person;
    // Numbers come back from the host as 32-bit floats: 1.1 reads as 1.100000023841858.
    const same = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-4 : a === b);
    const own = (key, composed, def) => !same(p[key] ?? def, composed);
    const size = (key, value, d, cx) => this.change((q) => (q[key] = Math.max(8, Math.min(32, (q[key] ?? value) + d))), cx);
    const step = (key, value, d, lo, hi, cx) => this.change((q) => (q[key] = Math.round(Math.max(lo, Math.min(hi, (q[key] ?? value) + d)) * 100) / 100), cx);
    const fontRow = (which, sizeKey, title, family, def, sizeNow) =>
      v_flex()
        .w_full()
        .child(
          this.row(
            t,
            title,
            own(which, family, def) ? "This layout sets its own; yours shows in the others." : null,
            h_flex()
              .gap(8)
              .items_center()
              .child(this.fontButton(t, which, family, def))
              // The panels' text follows zoom: they size their rows to it.
              .when(Boolean(sizeKey), (el) => el.child(this.stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`, (_e, cx) => size(sizeKey, sizeNow, -1, cx), (_e, cx) => size(sizeKey, sizeNow, 1, cx)))),
          ),
        );
    return v_flex()
      .w_full()
      .child(this.heading(t, "Language"))
      .child(this.row(t, "Interface language", null, this.languagePicker(t, cx)))
      .child(div().h(18))
      .child(this.heading(t, "Layout"))
      .child(this.layoutPicker(t, cx))
      .child(div().h(18))
      .child(this.heading(t, "Theme"))
      .child(this.row(t, "Appearance", "Light or dark, or as your system is now.", this.appearancePicker(t, cx)))
      .child(div().pt(12).pb(8).text_size(12.5).text_color(t.dim).child("For the layout you're in: each layout keeps its own light and dark theme."))
      .child(div().pb(6).text_size(12.5).font_medium().text_color(t.muted).child("Dark"))
      .child(this.themePicker(t, false))
      .child(div().pt(10).pb(6).text_size(12.5).font_medium().text_color(t.muted).child("Light"))
      .child(this.themePicker(t, true))
      .child(div().h(18))
      .child(this.heading(t, "Size and fonts"))
      .child(
        this.row(
          t,
          "Zoom",
          "Everything: terminals, panels, text.",
          h_flex()
            .gap(8)
            .items_center()
            .child(this.stepper(t, "st-zoom", `${Math.round(s.zoom * 100)}%`, () => run("app.zoom_out"), () => run("app.zoom_in")))
            .child(this.button(t, "st-zoom-reset", "Reset", () => run("app.zoom_reset"))),
        ),
      )
      .child(fontRow("font", "font_size", "Terminal font", s.font_family, DEFAULT_FONT, s.font_size))
      .child(
        this.row(
          t,
          "Terminal font weight",
          own("font_weight", s.font_weight, 500) ? "This layout sets its own; yours shows in the others." : `Bold text is ${s.font_weight_bold ?? 700} (font_weight_bold in settings.json).`,
          this.stepper(t, "st-font_weight", `${s.font_weight}`, (_e, cx) => step("font_weight", s.font_weight, -100, 100, 900, cx), (_e, cx) => step("font_weight", s.font_weight, 100, 100, 900, cx)),
        ),
      )
      .children([
        ["terminal_line_height", "Terminal line height", 0.8, 2, 0.1],
        ["terminal_cell_width", "Terminal cell width", 0.8, 2, 0.05],
        ["terminal_scroll_speed", "Terminal scroll speed", 0.1, 5, 0.1],
      ].map(([key, title, min, max, step]) => {
        const by = (d) => (_e, cx) => this.change((q) => (q[key] = Math.max(min, Math.min(max, Math.round(Math.round(((q[key] ?? s[key]) + d) / step) * step * 100) / 100))), cx);
        return this.row(
          t, title,
          own(key, s[key], 1) ? "This layout sets its own; yours shows in the others." : null,
          this.stepper(t, `st-${key}`, `${Math.round(s[key] * 100)}%`, by(-step), by(step)),
        );
      }))
      .child(fontRow("ui_font", null, "Interface font", s.ui_font_family, DEFAULT_UI_FONT));
  }

  keyboard(t) {
    const choices = [
      ["auto", "Automatic (Alt on US keyboards)"],
      ["on", "Alt"],
      ["off", "Types characters"],
      ["left", "Left Option is Alt"],
      ["right", "Right Option is Alt"],
    ];
    return v_flex()
      .w_full()
      .child(this.heading(t, "Option key"))
      .child(div().pb(12).text_size(13).text_color(t.dim).child("Use Option for terminal shortcuts or to type accents and special characters."))
      .children(choices.map(([value, label]) => {
        const on = (this.person.option_as_alt ?? "auto") === value;
        return h_flex()
          .id(`st-option-${value}`)
          .gap(10)
          .px(12)
          .py(10)
          .rounded(7)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx))
          .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
          .child(div().text_size(14).text_color(t.foreground).child(label));
      }));
  }

  // Machines -------------------------------------------------------------

  async loadMachines() {
    if (this.machineLoading) return;
    this.machineLoading = true;
    try {
      const r = await hc(["machine", "ls", "--json"]);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "Couldn't read machines.");
      const list = JSON.parse(r.stdout).machines;
      if (!Array.isArray(list)) throw new Error("Couldn't read machines.");
      this.machineList = list.filter((m) => !m.temporary);
      this.machineError = null;
    } catch (e) {
      this.machineError = String(e);
    } finally {
      this.machineLoading = false;
    }
  }

  machineAction(machine, action, cx, name) {
    if (this.machineBusy[machine]) return;
    if (action === "rename" && (!name?.trim() || name.trim() === machine)) return;
    this.machineBusy[machine] = action;
    delete this.machineResults[machine];
    this.machineEdit = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["machine", action, machine];
        if (action === "rename") args.push(name.trim());
        const r = await hc(args);
        let payload = null;
        try { payload = JSON.parse(r.stdout || r.stderr); } catch {}
        if (r.code !== 0) throw new Error(payload?.error?.message || (r.stderr || r.stdout || "It didn't work.").trim());
        const message = action === "update"
          ? `Updated ${machine}${payload?.version ? ` to hc ${payload.version}` : ""}; its terminals kept running.`
          : action === "rename" ? `Renamed ${machine} to ${name.trim()}.` : `Removed ${machine}; its terminals keep running there.`;
        if (action === "update") this.machineResults[machine] = { message, ok: true };
        else this.machineNotice = message;
      } catch (e) {
        this.machineResults[machine] = { message: String(e), ok: false };
      } finally {
        delete this.machineBusy[machine];
      }
      await this.loadMachines();
      cx.notify();
    });
  }

  olderCore(remote, local) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v ?? "");
    const a = parse(remote), b = parse(local);
    if (!a || !b) return false;
    for (let i = 1; i <= 3; i++) {
      if (+a[i] !== +b[i]) return +a[i] < +b[i];
    }
    if (!a[4] || !b[4]) return Boolean(a[4] && !b[4]);
    const x = a[4].split("."), y = b[4].split(".");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (x[i] === undefined || y[i] === undefined) return x[i] === undefined;
      const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
      return xn && yn ? +x[i] < +y[i] : xn !== yn ? xn : x[i] < y[i];
    }
    return false;
  }

  machineRow(t, m, localVersion) {
    const busy = this.machineBusy[m.name];
    const edit = this.machineEdit?.machine === m.name ? this.machineEdit : null;
    const state = String(m.state ?? "unknown").replace(/[_-]/g, " ");
    const color = ["connected", "online"].includes(m.state) ? t.ansi2 : ["connecting", "reconnecting"].includes(m.state) ? t.working : t.blocked;
    const result = this.machineResults[m.name];
    const controls = h_flex().gap(6).items_center();
    if (busy) controls.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child(busy === "update" ? "Updating…" : busy === "rename" ? "Renaming…" : "Removing…"));
    else {
      if (this.olderCore(m.version, localVersion)) controls.child(this.button(t, `st-m-update-${m.name}`, "Update", (_e, cx) => this.machineAction(m.name, "update", cx)));
      for (const [action, label] of [["rename", "Rename"], ["rm", "Remove"]]) {
        controls.child(this.button(t, `st-m-${action}-${m.name}`, label, (_e, cx) => {
          this.machineEdit = { machine: m.name, action, name: m.name };
          if (action === "rename") {
            this.renameInput.set_value(m.name);
            this.renameInput.set_selected_range({ start: 0, end: encodeURIComponent(m.name).replace(/%[0-9A-F]{2}/g, "_").length });
            this.renameFocused = true;
            this.renameInput.focus();
          }
          cx.notify();
        }));
      }
    }
    const row = v_flex().w_full().py(12).gap(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().w(7).h(7).flex_none().rounded(4).bg(color))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(m.name))
          .child(div().text_size(12.5).text_color(t.dim).child(`${m.target ?? ""} · ${state} · ${m.version ? `hc ${m.version}` : "hc version unknown"}`)))
        .when(m.keeps_running_after_logout === false, el => el.child(div().id(`st-m-logout-${m.name}`)
          .text_color(t.blocked).cursor_pointer().tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click(() => run("mod.open", { name: "machine-add" })).child("⚠")))
        .child(controls.flex_none()));
    if (m.state === "needs_login") {
      const command = `hc machine login ${m.name}`;
      row.child(v_flex().gap(5)
        .child(div().text_size(12.5).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(command))
          .child(this.button(t, `st-m-login-copy-${m.name}`, this.copiedLogin === command ? "Copied" : "Copy", (_e, cx) => {
            cx.write_to_clipboard(command);
            this.copiedLogin = command;
            cx.notify();
          }))));
    }
    if (busy === "update") row.child(div().text_size(12.5).text_color(t.dim).child("Copying this computer's finch-core. Its terminals keep running."));
    if (edit && !busy) {
      const cancel = this.button(t, `st-m-cancel-${m.name}`, "Cancel", (_e, cx) => { this.machineEdit = null; this.handle.focus(); cx.notify(); });
      if (edit.action === "rm") row.child(v_flex().gap(8)
        .child(div().text_size(12.5).text_color(t.muted).child(`Remove ${m.name}? Its terminals keep running there.`))
        .child(h_flex().gap(6).child(cancel).child(this.button(t, `st-m-confirm-${m.name}`, "Remove machine", (_e, cx) => this.machineAction(m.name, "rm", cx)))));
      else row.child(v_flex().gap(6)
        .child(div().text_size(12).text_color(t.dim).child("New name (addresses using the old name stop working)"))
        .child(h_flex().gap(6).items_center()
          .child(Input.new(this.renameInput).flex_1().min_w(0).h(32).px(10).rounded(7).border_1().border_color(this.renameFocused ? t.accent : t.input).bg(t.background).text_size(13).text_color(t.foreground))
          .child(cancel).child(this.button(t, `st-m-save-${m.name}`, "Save", (_e, cx) => this.machineAction(m.name, "rename", cx, edit.name)))));
    }
    if (result) row.child(div().text_size(12.5).text_color(result.ok ? t.ansi2 : t.blocked).child(result.message));
    return row;
  }

  machines(t) {
    const version = updates().core.version;
    return v_flex().w_full()
      .child(this.heading(t, "Machines"))
      .child(div().pb(8).text_size(12.5).line_height("18px").text_color(t.dim).child("Your computers, reached over ssh. Their terminals keep running when you disconnect."))
      .child(this.row(t, "This computer", `Connected · ${version ? `hc ${version}` : "hc version unknown"}`, div().w(7).h(7).rounded(4).bg(t.ansi2)))
      .children((this.machineList ?? []).map((m) => this.machineRow(t, m, version)))
      .when(this.machineList === null && !this.machineError, (el) => el.child(h_flex().py(14).gap(8).items_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12.5).text_color(t.dim).child("Reading machines…"))))
      .when(this.machineList?.length === 0, (el) => el.child(div().py(14).text_size(12.5).text_color(t.dim).child("No other machines yet.")))
      .when(Boolean(this.machineError), (el) => el.child(div().py(10).text_size(12.5).text_color(t.blocked).child(this.machineError)))
      .when(Boolean(this.machineNotice), (el) => el.child(div().py(10).text_size(12.5).text_color(t.ansi2).child(this.machineNotice)))
      .child(h_flex().pt(16).child(this.button(t, "st-m-add", "Add a machine", () => run("mod.open", { name: "machine-add" }))));
  }

  // Alerts ---------------------------------------------------------------

  // Finch: what counts and how Finch tells you, each on or off (settings.json `alerts`,
  // the same in every layout; settings.rs `Alerts` holds the defaults).
  alerts(t) {
    const DEFAULTS = { blocked: true, done: true, highlight: true, ring: true, toast: true, badge: true, bounce: false, system: true };
    const a = { ...DEFAULTS, ...(this.person.alerts ?? {}) };
    const set = (key) => this.toggle(t, `st-alert-${key}`, a[key], (_e, cx) => this.change((p) => (p.alerts = { ...DEFAULTS, ...(p.alerts ?? {}), [key]: !a[key] }), cx));
    const sounds = this.person.sounds ?? {};
    const soundsOn = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "Finch's sound");
    const platform = window()?.platform;
    const modOff = (shared("finch.mods") ?? {})["better-alerts"] === false;
    return v_flex()
      .w_full()
      .child(this.heading(t, "When"))
      .child(this.row(t, "An agent needs you", "It asks a question or for permission, or stops on an error.", set("blocked")))
      .child(this.row(t, "An agent finished", "Its turn ended while you were looking at something else.", set("done")))
      .child(div().pt(18).child(this.heading(t, "How")))
      .child(this.row(t, "Highlight in the lists", "A dot and a tint on its session, space or tab, wherever your layout lists them. Lists keep their order.", set("highlight")))
      .child(this.row(t, "Ring around the pane", "A colored frame around the agent's terminal while it waits for you.", set("ring")))
      .child(this.row(t, "Note in the window", "A note in the corner of Finch; click it to go to the agent.", set("toast")))
      .when(platform === "macos", (el) => el.child(this.row(t, "Number on the Dock icon", "How many agents need you or finished unseen.", set("badge"))))
      .child(this.row(t, platform === "macos" ? "Bounce the Dock icon" : "Flash the taskbar entry", platform === "macos" ? "Once, while Finch is in the background." : "While Finch is in the background (X11; Wayland doesn't offer it).", set("bounce")))
      .child(this.row(t, "System notification", modOff ? "Turned off in Settings › Mods (System notifications)." : "In the system's notification center, with what the agent asked or answered.", h_flex().gap(8).items_center()
        .child(this.button(t, "st-alert-test", "Test", (_e, cx) => this.testNotification(cx)))
        .child(set("system"))))
      .when(Boolean(this.notificationTest), (el) => el.child(div().pt(8).text_size(12.5).line_height("18px").text_color(this.notificationTest.ok ? t.dim : t.blocked).child(this.notificationTest.message)))
      .child(this.row(t, "Notification list", "Everything that needed you, newest first; the bell in the status bar opens it.", this.button(t, "st-alert-inbox", "Open", () => openOverlay({ mod: "inbox", kind: "dialog", width: 380, height: 460 }))))
      .child(this.corner(t))
      .child(div().pt(18).child(this.heading(t, "Sounds")))
      .child(this.row(t, "Play sounds", "When an agent needs you, and when one finishes while you're not looking.", this.toggle(t, "st-sounds", soundsOn, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !soundsOn }), cx))))
      .child(this.row(t, "An agent needs you", file(sounds.blocked), this.button(t, "st-play-blocked", "Play", () => playSound("blocked"))))
      .child(this.row(t, "An agent finished", file(sounds.done), this.button(t, "st-play-done", "Play", () => playSound("done"))))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("Want your own sounds? Ask your agent to set sounds.done and sounds.blocked in settings.json to an MP3."));
  }

  // Finch: the windows in the bottom-right corner, each kind on or off, and the sessions
  // muted from their right-click menu (shared "finch.alerts.muted").
  corner(t) {
    const flag = (key) => shared(key) !== false;
    const set = (key) => this.toggle(t, `st-corner-${key.replace(/\W+/g, "-")}`, flag(key), (_e, cx) => { setShared(key, !flag(key)); cx.notify(); });
    const muted = Object.keys(shared("finch.alerts.muted") ?? {});
    const all = terminals();
    const nameOf = (address) => { const x = all.find((k) => k.address === address); return x ? `${x.labels?.where || x.name || x.program?.name || address}` : `${address} (closed)`; };
    const unmute = (address) => (_e, cx) => { const next = { ...(shared("finch.alerts.muted") ?? {}) }; delete next[address]; setShared("finch.alerts.muted", next); cx.notify(); };
    return v_flex().w_full()
      .child(div().pt(18).child(this.heading(t, "Windows in the corner")))
      .child(this.row(t, "Permission requests", "GigaCode asks \"may I run this?\" and no rule decides. Off: answer in the terminal. A guarded project's questions always show.", set("finch.permissions.card")))
      .child(this.row(t, "Project guard", "A project asks to turn its guard on, has a new version, or a session runs without it.", set("finch.corner.guard")))
      .child(this.row(t, "Long tasks", "A session's context is full: hand it over to a new one.", set("finch.corner.longwork")))
      .child(this.row(t, "Auto-retry", "The Stop button while a retry waits. Off: retries still happen.", set("finch.corner.retry")))
      .child(this.row(t, "Mods' notes", "Short notes from mods (\"Guard is on\", \"Saved\"). Errors always show.", set("finch.corner.notes")))
      .child(this.row(t, "Muted sessions", muted.length ? "No sounds, notes or corner windows from these; they still show in the lists. Right-click a terminal to mute or unmute it." : "None. Right-click a session's terminal › Mute alerts from this session.", div()))
      .children(muted.map((address) => h_flex().w_full().pl(16).py(4).gap(10).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(nameOf(address)))
        .child(this.button(t, `st-unmute-${address.replace(/\W+/g, "-")}`, "Unmute", unmute(address)))));
  }

  // Posts a test notification the way the System notifications mod does, and says what to check
  // when it doesn't show: macOS shows it as Script Editor's, Linux needs notify-send.
  testNotification(cx) {
    const platform = window()?.platform;
    cx.spawn(async (cx) => {
      let ok = false;
      try {
        const r = platform === "macos"
          ? await exec("osascript", ["-e", 'display notification "If you see this, system notifications work." with title "Finch"'])
          : await exec("notify-send", ["-a", "Finch", "Finch", "If you see this, system notifications work."]);
        ok = r.code === 0;
      } catch {}
      this.notificationTest = platform === "macos"
        ? { ok, message: ok ? "Sent. Nothing appeared? Allow notifications for Script Editor in System Settings › Notifications (Finch posts through it), and check Focus / Do Not Disturb." : "Couldn't run osascript." }
        : { ok, message: ok ? "Sent. Nothing appeared? Check that a notification daemon runs (dunst, mako, your desktop's own) and Do Not Disturb is off." : "notify-send isn't installed: install libnotify (libnotify-bin)." };
      cx.notify();
    });
  }

  // Mods -----------------------------------------------------------------

  // Finch: a small segmented choice: [[value, label], …].
  choice(t, id, value, options, pick) {
    return h_flex().flex_none().gap(2).p(2).rounded(7).border_1().border_color(t.border)
      .children(options.map(([v, label]) =>
        div().id(`${id}-${v}`).px(10).py(4).rounded(5).text_size(12.5).cursor_pointer()
          .bg(value === v ? t.selected : t.background).text_color(value === v ? t.foreground : t.muted)
          .on_click((_e, cx) => pick(v, cx)).child(label)));
  }

  // Finch: how agents open (shared with the + menus of every layout).
  viewChoice(t) {
    const view = shared("finch.agentView") ?? (shared("finch.chatWithAgents") === false ? "terminal" : "both");
    return h_flex().flex_none().gap(2).p(2).rounded(7).border_1().border_color(t.border)
      .children([["terminal", "Terminal"], ["chat", "Chat"], ["both", "Both"]].map(([v, label]) =>
        div().id(`st-view-${v}`).px(10).py(4).rounded(5).text_size(12.5).cursor_pointer()
          .bg(view === v ? t.selected : t.background).text_color(view === v ? t.foreground : t.muted)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { setShared("finch.agentView", v); cx.notify(); })
          .child(label)));
  }

  // Finch: file links (mods/file-links): where they open and which app.
  linkRows(t) {
    const mode = linkMode();
    const rows = [this.row(t, "Open file links in", "System: each kind of file in its usual app (Markdown may go to Obsidian, code to VS Code). Finch: a tab next to the session. App: always the one below.",
      this.choice(t, "st-links-mode", mode, [["system", "System"], ["finch", "Finch tab"], ["app", "App"]], (v, cx) => { setShared("finch.links.files", v); cx.notify(); }))];
    if (mode !== "app") return rows;
    const app = String(shared("finch.links.app") ?? "").trim();
    rows.push(this.row(t, "App", app ? `Opens with ${appLabel(app)}. Not found: type the path to the app (macOS: the .app; Linux: its launcher, such as bin/idea.sh).` : "Find the installed ones, or type the path: macOS, the .app; Linux, the launcher (bin/idea.sh of GigaIDE).",
      h_flex().gap(8).items_center().flex_none()
        .child(div().w(300).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.background).child(Input.new(this.linkApp).w_full().text_size(12.5).text_color(t.foreground)))
        .child(this.button(t, "st-links-find", "Find", (_e, cx) => this.findApps(cx)))));
    if (Array.isArray(this.foundApps)) {
      rows.push(v_flex().w_full().pl(16).pb(8).gap(2)
        .when(this.foundApps.length === 0, (el) => el.child(div().text_size(12.5).text_color(t.dim).child("No IDE or editor found; type the path above.")))
        .children(this.foundApps.map((p, i) => h_flex().id(`st-links-app-${i}`).h(28).px(8).gap(10).items_center().rounded(6).cursor_pointer()
          .bg(p === app ? t.selected : t.background).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { setShared("finch.links.app", p); this.linkApp.set_value(p); this.foundApps = null; cx.notify(); })
          .child(div().flex_none().text_size(13).text_color(t.foreground).child(appLabel(p)))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(p)))));
    }
    return rows;
  }

  findApps(cx) {
    this.foundApps = null;
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", FIND_APPS], { timeout: 10000 }).catch(() => null);
      const list = String(r?.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      const rank = (p) => (/giga/i.test(p) ? 0 : /idea|intellij|storm|charm/i.test(p) ? 1 : 2);
      this.foundApps = list.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      cx.notify();
    });
  }

  mods(t) {
    const state = shared("finch.mods") ?? {};
    const isOn = (x) => (x.id in state ? state[x.id] !== false : x.on);
    const flip = (x) => (_e, cx) => {
      const next = !isOn(x);
      setShared("finch.mods", { ...(shared("finch.mods") ?? {}), [x.id]: next });
      if (x.select) run("layout.select", { stack: x.select[0], child: next ? x.select[1] : x.select[2] });
      cx.notify();
    };
    const current = shared("layout");
    return v_flex()
      .w_full()
      .child(this.heading(t, "Shipped mods"))
      .children(EXTRAS.flatMap((x) => [
        this.row(t, x.title, x.key ? `${x.about} ${x.key}` : x.about,
          h_flex().gap(8).items_center().flex_none()
            .when(Boolean(x.open) && isOn(x), (el) => el.child(this.button(t, `st-open-${x.id}`, "Open", () => { closeOverlay(props()?.overlay); run("mod.open", { name: x.open }); })))
            // Finch: how many tries in a row (mods/retry), 1 to 10.
            .when(x.id === "retry" && isOn(x), (el) => el.child(this.stepper(t, "st-retry-max", String(retries()),
              (_e, cx) => { setShared("finch.retry.max", Math.max(1, retries() - 1)); cx.notify(); },
              (_e, cx) => { setShared("finch.retry.max", Math.min(10, retries() + 1)); cx.notify(); })))
            .child(this.toggle(t, `st-mod-${x.id}`, isOn(x), flip(x)))),
        // Finch: when GigaCode writes to other sessions: when asked, or on its own.
        ...(x.id === "sessions-link" && isOn(x) ? [this.row(t, "When to write to other sessions", "When asked: only when you tell it to pass something on. On its own: it checks which projects are open nearby and, when the problem is in one of them (a broken reporter while writing tests), writes to that project's agent itself and tells you in one line. Messages between sessions show in each session's Feed.",
          this.choice(t, "st-sessions-mode", shared("finch.sessions.mode") ?? "manual", [["manual", "When asked"], ["auto", "On its own"]], (v, cx) => { setShared("finch.sessions.mode", v); cx.notify(); }))] : []),
        // Finch: where file links from terminals open (mods/file-links).
        ...(x.id === "file-links" && isOn(x) ? this.linkRows(t) : []),
        // Finch: how a Markdown file opens (mods/file-tab).
        ...(x.id === "md-editor" && isOn(x) ? [this.row(t, "Open Markdown as", "The view a .md file opens in; each file tab switches it any time.",
          this.choice(t, "st-md-mode", ["code", "split"].includes(shared("finch.md.mode")) ? shared("finch.md.mode") : "preview", [["code", "Code"], ["split", "Side by side"], ["preview", "Preview"]], (v, cx) => { setShared("finch.md.mode", v); cx.notify(); }))] : []),
        // Finch: when to hand a session over, and whether to ask first (mods/longwork).
        ...(x.id === "handover" && isOn(x) ? [
          this.row(t, "Hand over at", "Tokens in the context at the last request. GigaCode compresses its context on its own when it gets close to the model's limit: hand over before that.",
            this.stepper(t, "st-handover-limit", `${Math.round(handoverLimit() / 1000)}K`,
              (_e, cx) => { setShared("finch.handover.limit", Math.max(20000, handoverLimit() - 10000)); cx.notify(); },
              (_e, cx) => { setShared("finch.handover.limit", Math.min(1000000, handoverLimit() + 10000)); cx.notify(); })),
          this.row(t, "How", "Ask: a card offers it. Automatically: between the agent's turns, without asking.",
            this.choice(t, "st-handover-mode", shared("finch.handover.mode") === "auto" ? "auto" : "ask", [["ask", "Ask"], ["auto", "Automatically"]], (v, cx) => { setShared("finch.handover.mode", v); cx.notify(); })),
        ] : []),
        // Finch: the permission window alone; the rules keep answering without it.
        ...(x.id === "permissions" && isOn(x) ? [this.row(t, "Permission window", "A window in the corner when GigaCode asks and no rule decides: once, always in this project, always everywhere, no. Off: answer in the terminal; the rules still work.",
          this.toggle(t, "st-perm-card", shared("finch.permissions.card") !== false, (_e, cx) => { setShared("finch.permissions.card", shared("finch.permissions.card") === false); cx.notify(); }))] : []),
      ]))
      .child(this.row(t, "Open agents as", "How a new agent opens: its terminal, its chat, or both side by side. Each agent's header switches it any time; the terminal keeps running behind the chat.",
        this.viewChoice(t)))
      .child(this.row(t, "Agents at once", "The most agents working at the same time; more started from the + menu wait in a queue. 0: no limit.",
        this.stepper(t, "st-limit", String(Number(shared("finch.limit") ?? 0)),
          (_e, cx) => { setShared("finch.limit", Math.max(0, Number(shared("finch.limit") ?? 0) - 1)); cx.notify(); },
          (_e, cx) => { setShared("finch.limit", Math.min(20, Number(shared("finch.limit") ?? 0) + 1)); cx.notify(); })))
      .child(div().h(18))
      .child(this.heading(t, "Layouts"))
      .children(EXTRA_LAYOUTS.map((l) =>
        this.row(t, l.title, l.about, current === l.id
          ? div().px(12).py(5).text_size(13).text_color(t.dim).child("In use")
          : this.button(t, `st-layout-${l.id}`, "Switch", () => run("layout.switch", { name: l.id })))))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("Mods and layouts work without the internet. PA-Advanced uses python3 for file operations; its search uses ripgrep when it's installed."));
  }

  diagnostics(t) {
    const log = sessionLogStatus() || {};
    return v_flex().w_full()
      .child(this.heading(t, "Session recovery"))
      .child(this.row(t, "Record session diagnostics",
        "Log window and core restarts, terminal exits and recovery decisions. Recording stays on until you turn it off.",
        this.toggle(t, "st-session-log", !!log.enabled, (_, cx) => {
          run("session.diagnostics", {enabled: !log.enabled});
          this.copiedPath = false;
          cx.timer.after(180, cx => cx.notify());
        })))
      .child(div().pt(14).text_size(13).line_height("19px").text_color(t.muted)
        .child("Turn this on before closing Finch. Reproduce the issue, reopen Finch, then turn it off and share the log file if needed."))
      .when(!!log.exists, el => el.child(v_flex().mt(18).gap(10).p(14).rounded(8).bg(t.raised)
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child("session-recovery.log"))
        .child(div().text_size(12).text_color(t.muted).child(log.path))
        .child(h_flex().gap(8)
          .child(this.button(t, "st-session-log-reveal", "Show in folder", () => run("session.diagnostics", {reveal:true})))
          .child(this.button(t, "st-session-log-copy", this.copiedPath ? "Copied" : "Copy path", (_, cx) => {
            cx.write_to_clipboard(log.path);
            this.copiedPath = true;
            cx.notify();
          })))))
      .child(div().pt(16).text_size(12.5).line_height("18px").text_color(t.dim)
        .child("Local only, up to 2 MB. No chat text, commands, folder paths or original session IDs. Turning recording off keeps the file."));
  }

  // About ----------------------------------------------------------------

  // Finch: what this build is. Finch never updates itself: a new version is
  // downloaded and installed by hand.
  about(t) {
    const u = updates();
    const f = finch();
    const edition = f?.closed ? "Closed network (GigaCode only)" : "Full";
    return v_flex()
      .w_full()
      .child(this.heading(t, "Finch"))
      .child(this.row(t, `Finch ${u.app.version}`, edition, div()))
      .child(this.row(t, `finch-core ${u.core.version ?? ""}`, "Runs your terminals and agents; ships inside the app.", div()))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("Finch doesn't update itself. To update, download the new version and install it over this one; your terminals keep running."));
  }

  // Updates (Finch's, unused in Finch) -----------------------------------

  updates(t) {
    const u = updates();
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const checked = u.checked ? ` Checked at ${at(u.checked)}.` : "";
    const result = u.checking ? "Checking\u2026" : u.checked
      ? `Up to date.${checked}`
      : "No successful check. Check your connection and try again.";
    // Pressed: "Checking\u2026" while it looks, then "Up to date" for a moment
    // (a find changes the row instead). One per row: an element shows once.
    const asked = this.asked && Date.now() - this.asked < 3000;
    const check = (id) =>
      !u.checks
        ? null
        : u.checking && this.asked
          ? div().px(12).py(5).text_size(13).text_color(t.dim).child("Checking\u2026")
          : asked && u.checked && !u.checking
            ? div().px(12).py(5).text_size(13).text_color(t.ansi2).child("\u2713 Up to date")
            : this.button(t, id, "Check now", (_e, cx) => {
                this.asked = Date.now();
                run("app.check_updates");
                cx.notify();
              });
    const primary = (id, label, f) =>
      div().id(id).px(12).py(5).rounded(7).cursor_pointer().bg(t.accent).text_color(t.accent_foreground).text_size(13).font_semibold().hover((s) => s.opacity(0.9)).on_click(f).child(label);
    const app = !u.app.updates
      ? ["A build from source: it updates with git, not here.", null]
      : u.app.ready
        ? [`${u.app.ready} is ready. Restart to switch now; it also switches when you quit.`, primary("st-app-update", "Restart to update", () => run("app.update"))]
        : [result, check("st-check-app")];
    const c = u.core;
    const core = c.managed
      ? [`Managed by ${c.managed}: update it there.${c.ready ? ` ${c.ready} is available.` : ""}`, u.checks ? check("st-check-core") : null]
      : c.updating
        ? ["Updating\u2026 your terminals keep running.", null]
        : c.error
          ? [`The update failed: ${c.error}`, primary("st-core-retry", "Try again", () => run("app.update_core"))]
          : c.ready
            ? [`${c.ready} is ready. Your terminals keep running through it.`, primary("st-core-update", "Update finch-core", () => run("app.update_core"))]
            : u.checks
              ? [result, check("st-check-core")]
              : ["Not checked: a build from source looks for no updates.", null];
    return v_flex()
      .w_full()
      .child(this.heading(t, "Finch"))
      .child(this.row(t, `Finch ${u.app.version}`, app[0], h_flex().gap(8).flex_none()
        .child(this.button(t, "st-whats-new", "What's new", () => { closeOverlay(props()?.overlay); run("app.whats_new"); }))
        .when(Boolean(app[1]), (el) => el.child(app[1]))))
      .child(div().h(18))
      .child(this.heading(t, "finch-core"))
      .child(this.row(t, `finch-core ${c.version ?? ""}`, core[0], core[1] ?? div()))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("Finch looks for both every hour and tells you in the corner. finch-core runs your terminals, so they keep running through its updates."));
  }


  // Privacy --------------------------------------------------------------

  // A report as it goes out, one line per line of JSON.
  report(t, id, title, about, report) {
    const lines = JSON.stringify(report, null, 2).split("\n");
    return v_flex()
      .w_full()
      .pt(14)
      .gap(4)
      .child(div().text_size(13.5).text_color(t.foreground).child(title))
      .when(Boolean(about), (el) => el.child(div().text_size(12.5).text_color(t.dim).child(about)))
      .child(
        v_flex()
          .id(id)
          .mt(4)
          .w_full()
          .p(10)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .children(lines.map((l) => div().font_family(DEFAULT_FONT).text_size(12).line_height("17px").text_color(t.muted).whitespace_nowrap().child(l || " "))),
      );
  }

  privacy(t) {
    const s = telemetry();
    const on = s ? s.setting : this.person.telemetry !== false;
    const at = (secs) => new Date(secs * 1000).toLocaleString();
    const why = s?.off_because ? `Off for now: ${s.off_because} is set where Finch started.` : null;
    const body = v_flex()
      .w_full()
      .child(this.heading(t, "Usage data"))
      .child(
        this.row(
          t,
          "Share anonymous usage data",
          why ?? "Once a day: which agents and features you use, how many spaces and tabs, your system and Finch's version. Never what's in your terminals, never names of files, folders or projects.",
          this.toggle(t, "st-telemetry", on, (_e, cx) =>
            this.change((p) => {
              if (on) p.telemetry = false;
              else delete p.telemetry;
            }, cx),
          ),
        ),
      )
      .child(
        this.row(
          t,
          "What we send",
          s && !s.sends ? "This build never sends: it's built from source. You can still see what a release would send." : "Exactly what leaves your computer, word for word.",
          this.button(t, "st-telemetry-show", this.showData ? "Hide" : "Show", (_e, cx) => {
            this.showData = !this.showData;
            cx.notify();
          }),
        ),
      );
    if (!this.showData) return body;
    if (!s?.enabled) return body.child(div().pt(14).text_size(13).text_color(t.dim).child("Nothing is collected or sent while it's off."));
    return body
      .children(s.queued.map((r, i) => this.report(t, `st-tq-${i}`, `Waiting to send: ${r.day}`, "Sent as is, soon.", r)))
      .when(Boolean(s.draft), (el) => el.child(this.report(t, "st-td", "Today so far", "A draft: it changes until the day ends (UTC), then goes out once.", s.draft)))
      .when(Boolean(s.last_sent), (el) => el.child(this.report(t, "st-tl", `Last sent: ${s.last_sent.report.day}`, `Sent ${at(s.last_sent.at)}.`, s.last_sent.report)));
  }

  // ----------------------------------------------------------------------

  render(cx) {
    const t = theme();
    const u = updates();
    const waiting = Boolean(u.app.ready || (u.core.ready && !u.core.managed));
    const nav = v_flex()
      .flex_none()
      .w(190)
      .p(10)
      .gap(2)
      .border_r(1)
      .border_color(t.border)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().text_color(t.foreground).child("Settings"))
      .children(
        SECTIONS.map((s) => {
          const on = s.id === this.section;
          return h_flex()
            .id(`st-s-${s.id}`)
            .gap(10)
            .px(10)
            .py(7)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .bg(on ? t.raised : "#00000000")
            .hover((st) => st.bg(t.raised))
            .on_click((_e, cx) => {
              this.section = s.id;
              this.picking = null;
              this.machineEdit = null;
              this.handle.focus();
              if (s.id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
              cx.notify();
            })
            .child(svg(I(s.icon)).size(15).text_color(on ? t.accent : t.dim))
            .child(div().flex_1().text_size(13.5).text_color(on ? t.foreground : t.muted).child(s.title))
            ;
        }),
      );
    return h_flex()
      .id("settings")
      .track_focus(this.handle)
      .when(Boolean(this.picking), (el) => el.on_action("overlay.close", (_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }))
      .w_full()
      .h(620)
      .min_h(0)
      .items_start()
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.machineEdit) {
          if (k === "escape") this.machineEdit = null;
          else return;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape") {
          if (this.picking) this.picking = null;
          else return this.close();
          this.handle.focus();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(nav.h_full().child(div().flex_1()).when(false, (el) => el.child(this.button(t, "st-feedback", "Send feedback", () => { closeOverlay(props()?.overlay); run("app.feedback"); }))))
      .child(
        // A bar that always shows: the pages are taller than the dialog and
        // people should see that they scroll.
        div()
          .relative()
          .flex_1()
          .min_w(0)
          .h_full()
          .child(
            div()
              .id("st-body")
              .size_full()
              .overflow_y_scroll()
              // Padding inside, not on the scroll area: there it counts as
              // content and a page that fits still shows a bar.
              .child(
                div()
                  .px(28)
                  .py(22)
                  .child(
                    this.section === "look"
                      ? this.look(t, cx)
                      : this.section === "keyboard"
                        ? this.keyboard(t)
                      : this.section === "machines"
                        ? this.machines(t)
                      : this.section === "alerts"
                        ? this.alerts(t)
                        : this.section === "mods"
                          ? this.mods(t)
                          : this.section === "diagnostics" ? this.diagnostics(t) : this.about(t),
                  ),
              ),
          )
          .child(Scrollbar.vertical("st-body").mode("always").absolute().inset_0()),
      );
  }
}
