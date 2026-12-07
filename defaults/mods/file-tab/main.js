import { appearance, fontSize, metric, radius, L, style } from "./appearance.js";
// SPDX-License-Identifier: Apache-2.0
// ProdAdvice for Finch: customized interface and behavior, 2026. See NOTICE.
// A file as its own tab, next to the terminal tabs.
// Opened by find and my-files: run("tab.new", { name, mod: "file-tab", props: { file, on } }).
// Edit and Cmd+S to save; double-click the name to rename the file; "Открыть в" sends it to Obsidian or VS Code.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, TextView, Textarea, TextareaState, ScrollHandle, set_theme } from "gpui-base";
import { props, exec, appHome, watchFolder, readTextFile, writeTextFile, theme, settings, focused, spaces, panes, run, notify, shared, setShared, nextCommand, saveClipboardImage } from "finch";

import { operation, isLocked, activeDocuments, workspace, fileGlyph, basename, parent, samePath, native, isWindowsPath, tilde, onMac, openExternal, shortcut } from "./filesystem.js";
import { MdPreview } from "./md-preview.js";
import { TOOLS, addColumn, addRow, blockAt, blocks, continueList, format, formatTable, imageMarkdown, itemBody, outline, toggleTask, words } from "./md-edit.js";

// Finch: the Markdown editor's modes, and its switch in Settings › Mods (on unless turned off).
const MD_MODES = [["code", "Code", "Код"], ["split", "Side by side", "Рядом"], ["preview", "Preview", "Превью"]];
const TIPS_RU = {
  bold: "Жирный (⌘B)", italic: "Курсив (⌘I)", strike: "Зачёркнутый (⌘⇧X)", code: "Код в строке (⌘E)",
  h1: "Заголовок 1 (⌘1)", h2: "Заголовок 2 (⌘2)", h3: "Заголовок 3 (⌘3)", ul: "Маркированный список", ol: "Нумерованный список",
  task: "Чек-лист", quote: "Цитата", outdent: "Уменьшить отступ (⌘[)", indent: "Увеличить отступ (⌘])",
  link: "Ссылка (⌘K)", block: "Блок кода", table: "Таблица", rule: "Разделитель",
};
const mdEditorOn = () => (shared("finch.mods") ?? {})["md-editor"] !== false;
const isMd = (ext) => ext === "md" || ext === "markdown";
// The smallest change that turns `a` into `b`: { start, end (in a), text }.
function diffRange(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  return { start: s, end: ea, text: b.slice(s, eb) };
}
// Puts `next` into a text state as one edit (undo keeps working) and the cursor at `at`.
function putText(state, next, at) {
  const d = diffRange(state.value(), next);
  state.set_selected_range({ start: d.start, end: d.end });
  state.replace(d.text);
  if (at) state.set_selected_range(at);
}

const LANG = { ts: "js", tsx: "js", mjs: "js", cjs: "js", jsx: "js", js: "js", json: "json", jsonc: "json", md: "markdown", markdown: "markdown", py: "python", sh: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", toml: "yaml", html: "html", css: "css", rs: "rust", go: "go", vue: "html", svelte: "html" };
const base = (p) => isWindowsPath(p) ? basename(p) : p.split("/").pop();

// The editor paints its selection with Base's "accent" at ~39% opacity, and Finch maps
// accent to the theme's hover color, so on dark themes the selection is invisible.
// Pick an accent that, at that opacity over the background, lands on the theme's "selection".
const SEL_ALPHA = 0.39;
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
function selectionAccent(t) {
  if (!/^#[0-9a-f]{6}/i.test(t.selection ?? "") || !/^#[0-9a-f]{6}/i.test(t.background ?? "")) return null;
  const bg = hex(t.background), sel = hex(t.selection);
  return "#" + bg.map((b, i) => Math.max(0, Math.min(255, Math.round(b + (sel[i] - b) / SEL_ALPHA))).toString(16).padStart(2, "0")).join("");
}
const OPEN_IN = [
  { id: "code", label: "VS Code", app: "Visual Studio Code", bundle: "com.microsoft.VSCode", icon: "mods/file-tab/code.svg" },
  { id: "obsidian", label: "Obsidian", app: "Obsidian", bundle: "md.obsidian", icon: "mods/file-tab/notes.svg" },
];
// The real app icons are not shipped: each is read from the app installed on
// this Mac and converted once to a PNG in this mod's folder (app-icons/).
// Without the app (or on failure) the neutral badge stays.
const APP_ICONS = "mods/file-tab/app-icons";
const ICON_SCRIPT = `set -e
app=$(mdfind "kMDItemCFBundleIdentifier == '$1'" 2>/dev/null | head -n 1)
[ -d "$app" ] || app="/Applications/$2.app"
[ -d "$app" ] || exit 3
icon=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIconFile" "$app/Contents/Info.plist")
case "$icon" in *.icns) ;; *) icon="$icon.icns" ;; esac
src="$app/Contents/Resources/$icon"
[ -f "$src" ] || exit 4
mkdir -p "$(dirname "$3")"
[ "$3" -nt "$src" ] || sips -s format png -Z 64 "$src" --out "$3" >/dev/null`;
let appIcons = null;
function loadAppIcons() {
  // Converting app icons needs macOS tools; elsewhere the neutral badges stay.
  if (!onMac()) return Promise.resolve({});
  appIcons ??= Promise.all(OPEN_IN.map(async (a) => {
    const rel = `${APP_ICONS}/${a.id}.png`;
    const r = await exec("sh", ["-c", ICON_SCRIPT, "app-icon", a.bundle, a.app, `${appHome()}/${rel}`], { timeout: 15000 }).catch(() => null);
    return [a.id, r?.code === 0 ? rel : null];
  })).then(Object.fromEntries);
  return appIcons;
}

export default class FileTab extends View {
  init(p, cx) {
    const pr = { ...(p ?? {}), ...(props() ?? {}) };
    this.file = pr.file; this.on = pr.on ?? null;
    this.appIcons = null;
    this.pr = pr;
    const allSpaces = spaces();
    this.tab = this.resolveTab(pr);
    this.space = pr.space || allSpaces.find(s => s.tabs.some(t => t.id === this.tab))?.id || focused()?.space;
    const document = (shared("files.documents") ?? {})[this.tab];
    if (document && document.on === this.on) { this.file = document.file; this.removed = document.removed; }
    else this.file = localStorage.getItem("file") || this.file;
    localStorage.setItem("tab", this.tab ?? "");
    workspace(this.space);
    this.h = cx.focus_handle();
    this.code = null; this.original = null; this.preview = Boolean(pr.preview); this.renaming = null; this.openMenu = Boolean(pr.menu);
    // Finch: the Markdown editor (code, side by side, or a preview edited block by block).
    const mode = shared("finch.md.mode");
    this.mode = pr.preview ? "preview" : MD_MODES.some(([m]) => m === mode) ? mode : "preview";
    this.mdScroll = ScrollHandle.new();
    this.mdEdit = null; // the block being edited in the preview: { index, start, end, state, prev }
    this.codePrev = { prev: null };
    this.ext = (this.file?.includes(".") ? this.file.split(".").pop() : "txt").toLowerCase();
    this.register();
    if (!this.tab) this.retryTab(cx);
    if (!this.file) { this.error = L("No file path", "Нет пути к файлу"); return; }
    this.load(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const name = c?.name ?? c?.command ?? c;
        if (name === "save") await this.save(cx);
        else if (isMd(this.ext) && this.focusedHere() && (TOOLS.some(([id]) => id === name) || name === "indent" || name === "outdent")) this.applyFormat(name);
        else if (isMd(this.ext) && this.focusedHere() && /^md-(code|split|preview|outline)$/.test(name)) {
          if (name === "md-outline") setShared("finch.md.outline", !shared("finch.md.outline"));
          else this.setMode(name.slice(3), cx);
        }
        else if (name === "focus") this.h.focus();
        cx.notify();
      }
    });    // Last, so the file's own load stays the first task.
    cx.spawn(async (cx) => { this.appIcons = await loadAppIcons(); cx.notify(); });
  }

  // The tab this editor lives in: its own pane is a file-tab pane in that tab.
  resolveTab(pr) {
    const allSpaces = spaces(), allPanes = panes();
    const validTab = id => allSpaces.some(s => (!pr.space || s.id === pr.space) && s.tabs.some(t => t.id === id)) && allPanes.some(p => p.tab === id && p.mod === "file-tab");
    const remembered = localStorage.getItem("tab");
    const previous = (shared("file-tab.open") ?? {})[pr.file];
    // A tab another file's editor already owns is never taken: a new file tab
    // can mount while the previous file's tab still has the focus.
    const docs = shared("files.documents") ?? {};
    const free = id => !docs[id] || (docs[id].file === pr.file && (docs[id].on ?? null) === this.on);
    const candidates = allSpaces.flatMap(s => s.tabs.filter(t => t.name === base(pr.file) && validTab(t.id) && free(t.id) && (!pr.space || s.id === pr.space)));
    const focusedTab = validTab(focused()?.tab) && free(focused().tab) ? focused().tab : null;
    return (validTab(remembered) ? remembered : candidates.length === 1 ? candidates[0].id : pr.space && focusedTab ? focusedTab : validTab(previous) && !docs[previous] ? previous : focusedTab) || null;
  }

  // Finch can start this copy before panes() lists its new pane (seen on
  // Windows). Without a tab the document is never registered, so renames,
  // moves and Trash would not reach this editor. Look again for a few seconds.
  retryTab(cx, tries = 0) {
    cx.timer.after(200, (cx) => {
      if (this.tab || this.closed) return;
      const tab = this.resolveTab(this.pr);
      if (!tab) { if (tries < 25) this.retryTab(cx, tries + 1); return; }
      this.tab = tab;
      this.space = this.pr.space || spaces().find(s => s.tabs.some(t => t.id === tab))?.id || this.space;
      localStorage.setItem("tab", tab);
      this.register();
      cx.notify();
    });
  }

  // file -> tab id, so opening the same file again just shows its tab
  register(old) {
    const map = { ...(shared("file-tab.open") ?? {}) };
    if (old) delete map[old];
    if (this.file && this.tab) map[this.file] = this.tab;
    setShared("file-tab.open", map);
    this.publish();
  }

  publish() {
    if (!this.tab) return;
    const all = activeDocuments(), old = all[this.tab];
    const next = { file: this.file, on: this.on, space: this.space, dirty: this.dirty(), saving: Boolean(this.saving), removed: Boolean(this.removed) };
    if (JSON.stringify(old) !== JSON.stringify(next)) setShared("files.documents", { ...all, [this.tab]: next });
    localStorage.setItem("file", this.file);
  }

  snapshot() {
    this.publish();
    if (this.dirty()) localStorage.setItem("draft", JSON.stringify({ file: this.file, original: this.original, text: this.code.value() }));
    else localStorage.removeItem("draft");
  }

  syncDocument() {
    const document = (shared("files.documents") ?? {})[this.tab];
    if (!document || document.on !== this.on) return;
    if (document.file !== this.file) {
      this.file = document.file;
      this.ext = (this.file.includes(".") ? this.file.split(".").pop() : "txt").toLowerCase();
      localStorage.setItem("file", this.file);
    }
    this.removed = Boolean(document.removed);
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        const file = this.file;
        const text = await readTextFile(file, { on: this.on });
        this.syncDocument();
        if (file !== this.file) { this.load(cx); return; }
        this.applySelection(cx);
        if (text === null) this.error = L("The file is missing or larger than 1 MB", "Файла нет или он больше 1 МБ");
        else if (text.includes("\0")) this.error = L("Binary file, cannot show as text", "Бинарный файл, текстом не показать");
        else {
          const t = theme();
          this.editable = !this.on; this.original = text;
          let draft;
          try { draft = JSON.parse(localStorage.getItem("draft") ?? "null"); } catch {}
          if (draft?.file === this.file) this.original = draft.original;
          this.code = this.makeEditor(draft?.file === this.file ? draft.text : text);
          this.publish();
          this.watchDisk(cx);
        }
      } catch (e) { this.error = L(`Could not open: ${e}`, `Не открылся: ${e}`); }
      cx.notify();
    });
  }

  // One monitor per open document. Replacing it invalidates pending reads and timers.
  watchDisk(cx) {
    const file = this.removed || !this.code ? null : this.file;
    if (this.closed) return;
    if (this.disk?.file === file && !(this.disk.missed && !this.saving && !this.dirty())) return;
    this.disk?.watch?.cancel();
    this.disk = null;
    if (!file) return;
    const disk = this.disk = { file };
    const dir = parent(file);
    const current = () => this.disk === disk && !this.closed && !this.removed && this.file === file;
    const reload = async cx => {
      if (!current()) return;
      if (this.dirty() || this.saving || this.mdEdit) { disk.missed = true; return; }
      const editor = this.code, original = this.original;
      const text = await readTextFile(file, { on: this.on }).catch(() => null);
      if (!current()) return;
      if (editor !== this.code || this.original !== original || this.dirty() || this.saving) {
        disk.missed = true;
        cx.notify();
        return;
      }
      if (text === null || text === original || text.includes("\0")) return;
      this.original = text;
      this.code = this.makeEditor(text);
      editor.release();
      this.publish();
      cx.notify();
    };
    const monitor = async cx => {
      // Arm the next watch before reading, so edits during a slow read are delivered.
      let refresh = true;
      while (current()) {
        let batch;
        if (!this.on) {
          try {
            disk.watch = watchFolder(dir);
            batch = disk.watch.catch(() => null);
          } catch { /* Retry after the fallback interval. */ }
        }
        if (refresh) await reload(cx);
        const paths = batch && await batch;
        if (!current()) return;
        if (!paths?.length) {
          cx.timer.after(5000, cx => { if (current()) cx.spawn(monitor); });
          return;
        }
        refresh = paths.some(path => samePath(path, file) || samePath(path, dir));
      }
    };
    cx.spawn(monitor);
  }

  editorOptions() {
    const t = theme();
    return {
      language: LANG[this.ext] ?? this.ext, readonly: !this.editable, soft_wrap: true,
      line_numbers: !["md", "markdown", "txt"].includes(this.ext),
      font_family: appearance().fonts.editor, font_size: fontSize("fileTab.editor"),
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
    };
  }

  makeEditor(value) {
    const options = this.editorOptions();
    const editor = EditorState.new({ ...options, value });
    const holder = this.codePrev = { prev: value };
    editor.on("change", (_e, cx) => { if (isMd(this.ext) && mdEditorOn()) this.smartEnter(editor, holder); this.snapshot(); cx.notify(); });
    if (isMd(this.ext)) editor.on("paste_other", (_e, cx) => cx.spawn(async (cx) => { this.pasteImage(editor); cx.notify(); }));
    this.editorStyle = JSON.stringify(options);
    return editor;
  }

  refreshEditorStyle(cx) {
    if (!this.code || this.saving || this.restyleQueued || JSON.stringify(this.editorOptions()) === this.editorStyle) return;
    this.restyleQueued = true;
    cx.spawn(async cx => {
      try {
        // Native editor style is fixed on creation. Rebuild only when styling
        // actually differs, retaining the text, original snapshot and dirty flag.
        await exec("true", []);
        if (this.closed || !this.code || this.saving) return;
        const old = this.code;
        this.code = this.makeEditor(old.value());
        old.release();
        this.snapshot();
      } finally { this.restyleQueued = false; cx.notify(); }
    });
  }

  // set_theme is only legal in an event handler or a task right after a host call.
  // Finch resets Base tokens on its own (opening tabs, etc.) and cx.theme() can lag behind,
  // so a press or Shift in the editor re-applies it unconditionally (force).
  applySelection(cx, force) {
    const t = theme(), accent = selectionAccent(t);
    this.selKey = `${t.background}/${t.selection}`;
    if (!accent) return;
    try {
      const th = cx.theme();
      if (!force && th.colors.accent === accent) return;
      set_theme({ appearance: th.appearance, tokens: { colors: { ...th.colors, accent }, spacing: th.spacing, radius: th.radius } });
    } catch (e) { console.log("file-tab: selection color not applied", e); }
  }

  dirty() { return Boolean(this.code && this.editable && this.code.value() !== this.original); }

  async save(cx) {
    this.syncDocument();
    if (this.removed || isLocked(this.file)) { notify({ title: L("Not saved", "Не сохранено"), body: this.removed ? L("The file is in the Trash", "Файл находится в корзине") : L("Wait for the file operation", "Дождитесь файловой операции"), level: "warning" }); return; }
    if (!this.dirty() || this.saving) return;
    const text = this.code.value();
    this.saving = true; this.publish(); cx.notify();
    try { await writeTextFile(this.file, text, this.original); this.original = text; this.saveError = null; }
    catch (e) { this.saveError = L("The file changed on disk, not saved", "Файл изменился на диске, не сохранено"); }
    this.saving = false; this.snapshot(); cx.notify();
  }

  startRename(cx) {
    if (this.on) return notify({ title: L("File on another machine", "Файл на другой машине"), body: L("Only a local file can be renamed", "Переименовать можно только локальный файл"), level: "warning" });
    this.renaming = InputState.new({ value: base(this.file) });
    this.renaming.on("submit", (_e, cx) => this.rename(cx));
    this.renaming.focus();
    cx.notify();
  }

  async rename(cx) {
    const name = this.renaming?.value();
    this.renaming?.release(); this.renaming = null;
    if (!name || name === base(this.file)) return cx.notify();
    try {
      this.syncDocument();
      await operation({ action: "rename", path: this.file, on: this.on }, name);
      this.syncDocument(); this.publish();
    } catch (e) { notify({ title: L("Not renamed", "Не переименован"), body: String(e.message ?? e), level: "error" }); }
    cx.notify();
  }

  async openIn(a) {
    let r;
    if (!onMac()) {
      // Both apps register a link handler on Windows: vscode://file/C:/x.md, obsidian://open?path=...
      const link = a.id === "obsidian" ? `obsidian://open?path=${encodeURIComponent(this.file)}` : `vscode://file/${encodeURI(native(this.file).replace(/\\/g, "/"))}`;
      try { await openExternal(link); }
      catch (e) { notify({ title: L(`Could not open in ${a.label}`, `Не открылось в ${a.label}`), body: String(e.message ?? e), level: "error" }); }
      return;
    }
    if (a.id === "obsidian") r = await exec("open", [`obsidian://open?path=${encodeURIComponent(this.file)}`]);
    else r = await exec("open", ["-a", a.app, this.file]);
    if (r.code !== 0) notify({ title: L(`Could not open in ${a.label}`, `Не открылось в ${a.label}`), body: r.stderr.trim(), level: "error" });
  }

  async close() {
    this.closed = true;
    this.disk?.watch?.cancel();
    this.syncDocument();
    if (panes().some(p => p.tab === this.tab && p.mod === "file-tab")) {
      // Hot reload or application quit: retain the path and unsaved buffer.
      this.snapshot();
    } else {
      const docs = activeDocuments(); delete docs[this.tab]; setShared("files.documents", docs);
      const map = { ...(shared("file-tab.open") ?? {}) };
      if (map[this.file] === this.tab) { delete map[this.file]; setShared("file-tab.open", map); }
    }
  }

  // ── Finch: the Markdown editor ──

  // Whether this copy's pane has the keyboard (keys reach every shown copy).
  focusedHere() {
    return panes().some((p) => p.tab === this.tab && p.mod === "file-tab" && p.focused) || focused()?.tab === this.tab;
  }

  // The text state the toolbar acts on: the block being edited, else the source.
  target() { return this.mdEdit?.state ?? this.code; }

  applyFormat(id) {
    const state = this.target();
    if (!state || !this.editable) return;
    if (this.mode === "preview" && !this.mdEdit) { this.mode = "split"; }
    const r = format(state.value(), state.selected_range(), id);
    putText(state, r.value, r.sel);
    state.focus();
  }

  // Enter in a list: the next item gets its marker; Enter on an empty item ends the list.
  smartEnter(state, holder) {
    const now = state.value();
    if (holder.busy) { holder.prev = now; return; }
    const r = state.selected_range();
    const c = holder.prev == null ? null : continueList(holder.prev, now, r.end);
    holder.prev = now;
    if (!c) return;
    holder.busy = true;
    try { putText(state, c.value, { start: c.cursor, end: c.cursor }); } finally { holder.busy = false; holder.prev = state.value(); }
  }

  // An image pasted: saved in assets/ next to the document, its Markdown put at the cursor.
  pasteImage(state) {
    if (this.on || !this.file) return;
    const dir = this.file.slice(0, this.file.lastIndexOf("/"));
    const saved = saveClipboardImage(`${dir}/assets`);
    if (!saved) return;
    if (saved.error) { notify({ title: L("Image not pasted", "Картинка не вставлена"), body: saved.error, level: "warning" }); return; }
    state.replace(imageMarkdown(`assets/${saved.name}`));
  }

  setMode(mode, cx) {
    if (this.mdEdit) this.finishEdit();
    this.mode = mode;
    setShared("finch.md.mode", mode);
    cx.notify();
  }

  // Click on a block in the preview: its source opens in place.
  startEdit(index, cx) {
    if (!this.editable || !this.code) return;
    if (this.mdEdit) this.finishEdit();
    const b = blocks(this.code.value())[index];
    if (!b) return;
    const state = TextareaState.new({ value: b.src });
    state.set_auto_grow(1, 60);
    state.set_soft_wrap(true);
    const edit = { index, start: b.start, end: b.end, kind: b.kind, state, prev: b.src };
    state.on("change", (_e, cx) => { this.smartEnter(state, edit); cx.notify(); });
    state.on("paste_other", (_e, cx) => cx.spawn(async (cx) => { this.pasteImage(state); cx.notify(); }));
    this.mdEdit = edit;
    state.focus();
    cx.notify();
  }

  // The edited block goes back into the document (one undo step in the source).
  finishEdit() {
    const e = this.mdEdit;
    if (!e) return;
    this.mdEdit = null;
    const src = e.state.value();
    const text = this.code.value();
    if (text.slice(e.start, e.end) !== src) {
      this.code.set_selected_range({ start: e.start, end: e.end });
      this.code.replace(src);
      this.snapshot();
    }
    e.state.release();
  }

  // Tables, while one is edited: line it up, add a row or a column.
  tableAction(fn) {
    const e = this.mdEdit;
    if (!e) return;
    e.state.set_value(fn(e.state.value()));
    e.state.focus();
  }

  toggleBox(b, cx) {
    if (!this.editable || b.box == null) return;
    if (this.mdEdit) this.finishEdit();
    const text = this.code.value();
    const next = toggleTask(text, b.box);
    if (next === text) return;
    this.code.set_selected_range({ start: b.box + 1, end: b.box + 2 });
    this.code.replace(next[b.box + 1]);
    this.snapshot();
    cx.notify();
  }

  // The outline: jump to a heading in the source and the preview.
  jump(h, cx) {
    if (this.mdEdit) this.finishEdit();
    this.mdScroll.scroll_to_item(h.block);
    if (this.mode !== "preview") { this.code.set_selected_range({ start: h.start, end: h.start }); this.code.focus(); }
    cx.notify();
  }

  // One block of the preview: a box to tick, or Markdown (with pictures on macOS).
  blockView(b, i, cx) {
    const t = theme();
    const fs = fontSize("fileTab.body");
    let body;
    if (b.kind === "item") {
      const marker = b.task
        ? div().id(`md-box-${i}`).flex_none().mt(3).size(15).rounded(radius(4)).border_1().cursor_pointer()
            .border_color(b.done ? t.accent : t.input).bg(b.done ? t.accent : t.background)
            .flex().items_center().justify_center().text_size(11).text_color(t.accent_foreground ?? t.background)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.toggleBox(b, cx); })
            .child(b.done ? "✓" : "")
        : div().flex_none().w(16).text_color(t.dim).child(b.ordered ? (b.src.trim().match(/^\d+[.)]/)?.[0] ?? "•") : "•");
      body = h_flex().gap(8).items_start().pl(b.indent * 8)
        .child(marker)
        .child(div().flex_1().min_w(0).when(b.task && b.done, (el) => el.text_color(t.dim)).child(this.markdownView(itemBody(b), `b${i}`, cx)));
    } else {
      body = this.markdownView(b.src, `b${i}`, cx);
    }
    const editable = this.editable && !this.removed;
    return div().id(`md-block-${i}`).w_full().px(8).py(3).rounded(radius(6)).text_size(fs)
      .when(editable, (el) => el.cursor_text().hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          if (this.mode === "split") { this.code.set_selected_range({ start: b.start, end: b.start }); this.code.focus(); cx.notify(); return; }
          this.startEdit(i, cx);
        }))
      .child(body);
  }

  // The block being edited: its source in place, with table helpers for a table.
  editView(cx) {
    const t = theme();
    const e = this.mdEdit;
    const code = e.kind === "code" || e.kind === "table" || e.kind === "front";
    const btn = (id, label, fn) => div().id(id).px(8).py(2).rounded(radius(5)).text_size(fontSize("fileTab.meta")).cursor_pointer()
      .border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { fn(); cx.notify(); }).child(label);
    return v_flex().id(`md-edit-${e.index}`).w_full().gap(4).px(6).py(6).rounded(radius(6)).border_1().border_color(t.accent).bg(t.background)
      .child(Textarea.new(e.state).w_full().text_size(fontSize("fileTab.body"))
        .when(code, (el) => el.font_family(appearance().fonts.editor)))
      .child(h_flex().gap(6).items_center()
        .when(e.kind === "table", (el) => el
          .child(btn("md-t-fmt", L("Line up", "Выровнять"), () => this.tableAction(formatTable)))
          .child(btn("md-t-row", L("+ Row", "+ Строка"), () => this.tableAction(addRow)))
          .child(btn("md-t-col", L("+ Column", "+ Столбец"), () => this.tableAction(addColumn))))
        .child(div().flex_1())
        .child(div().text_size(fontSize("fileTab.hint")).text_color(t.dim).child(L("Esc or a click outside: done", "Esc или клик мимо — готово")))
        .child(btn("md-done", L("Done", "Готово"), () => this.finishEdit())));
  }

  // The preview: blocks (each a direct child, so the outline can scroll to it).
  previewView(cx) {
    const t = theme();
    const list = blocks(this.code.value());
    return div().id("ft-md").flex_1().min_w(0).min_h(0).overflow_y_scrollbar().track_scroll(this.mdScroll).px(20).py(14)
      .on_mouse_down("left", (_e, cx) => { if (this.mdEdit) { this.finishEdit(); cx.notify(); } })
      .children(list.map((b, i) => (this.mdEdit?.index === i
        ? div().id(`md-slot-${i}`).w_full().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(this.editView(cx))
        : this.blockView(b, i, cx))))
      .when(list.length === 0 && this.editable, (el) => el.child(div().id("md-empty").p(10).text_color(t.dim).cursor_text()
        .on_click((_e, cx) => { this.code.set_value("\n"); this.startEdit(0, cx); })
        .child(L("Empty. Click to write, or switch to Code.", "Пусто. Щёлкните, чтобы писать, или переключитесь на «Код»."))));
  }

  toolbar(t) {
    return h_flex().id("md-toolbar").flex_none().h(32).px(8).gap(1).items_center().border_b(1).border_color(t.border).bg(t.background).overflow_x_scroll()
      .children(TOOLS.map(([id, label, tip]) => id === "|"
        ? div().flex_none().w(1).h(16).mx(4).bg(t.border)
        : div().id(`md-${id}`).flex_none().px(7).h(24).flex().items_center().rounded(radius(5)).text_size(12).font_weight(appearance().weights.semibold)
            .text_color(t.muted).cursor_pointer().tooltip(L(tip, TIPS_RU[id] ?? tip)).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.applyFormat(id); cx.notify(); })
            .child(label)))
      .child(div().flex_1())
      .child(div().id("md-outline-btn").flex_none().px(8).h(24).flex().items_center().rounded(radius(5)).text_size(12).cursor_pointer()
        .text_color(shared("finch.md.outline") ? t.foreground : t.muted).when(Boolean(shared("finch.md.outline")), (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { setShared("finch.md.outline", !shared("finch.md.outline")); cx.notify(); })
        .child(L("Outline", "Оглавление")));
  }

  outlineView(t) {
    const list = outline(blocks(this.code.value()));
    return v_flex().id("md-outline").flex_none().w(200).h_full().overflow_y_scrollbar().border_r(1).border_color(t.border).bg(t.chrome).py(8).px(6).gap(1)
      .child(div().px(6).pb(4).text_size(fontSize("fileTab.meta")).text_color(t.dim).child(L("Outline", "Оглавление")))
      .when(list.length === 0, (el) => el.child(div().px(6).text_size(fontSize("fileTab.meta")).text_color(t.dim).child(L("No headings", "Нет заголовков"))))
      .children(list.map((h, i) => div().id(`md-h-${i}`).pl(6 + (h.level - 1) * 12).pr(6).py(3).rounded(radius(5)).truncate().cursor_pointer()
        .text_size(fontSize("fileTab.meta")).text_color(h.level === 1 ? t.foreground : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.jump(h, cx)).child(h.title)));
  }

  // The body of a Markdown file in the editor.
  markdownBody(cx) {
    const t = theme();
    const editor = div().id("ft-editor").flex_1().min_w(0).min_h(0).px(6)
      .on_mouse_down("left", (_e, cx) => this.applySelection(cx, true))
      .on_modifiers_changed((e, cx) => { if (e.modifiers?.shift) this.applySelection(cx, true); })
      .child(Editor.new(this.code).size_full());
    const main = this.mode === "code" ? editor
      : this.mode === "split" ? h_flex().flex_1().min_w(0).min_h(0).child(editor).child(div().w(1).h_full().bg(t.border)).child(this.previewView(cx))
      : this.previewView(cx);
    const text = this.code.value();
    return v_flex().flex_1().min_h(0)
      .when(this.editable && !this.removed, (el) => el.child(this.toolbar(t)))
      .child(h_flex().flex_1().min_h(0)
        .when(Boolean(shared("finch.md.outline")), (el) => el.child(this.outlineView(t)))
        .child(main))
      .child(h_flex().flex_none().h(22).px(12).gap(12).items_center().border_t(1).border_color(t.border).bg(t.chrome)
        .text_size(fontSize("fileTab.hint")).text_color(t.dim)
        .child(L(`${words(text)} words`, `${words(text)} слов`))
        .child(div().flex_1())
        .child(this.mode === "preview" && this.editable ? L("Click a block to edit it · ☐ ticks", "Щелчок по блоку — правка · ☐ отмечается") : L(`${shortcut("⌘B ⌘I ⌘K", "Ctrl+B Ctrl+I Ctrl+K")} · Enter continues a list`, `${shortcut("⌘B ⌘I ⌘K", "Ctrl+B Ctrl+I Ctrl+K")} · Enter продолжает список`)));
  }

  // One piece of Markdown: with pictures on macOS, as text elsewhere.
  markdownView(text, key, cx) {
    if (!onMac(this.on) || isWindowsPath(this.file)) return TextView.markdown(`ft-md-${key}`, text);
    const dir = this.file.slice(0, this.file.lastIndexOf("/")) || "/";
    if (!this.mdp || this.mdp.dir !== dir) this.mdp = new MdPreview(dir, this.on);
    return this.mdp.render(text, cx, key);
  }

  // Markdown preview. On macOS the pictures are drawn too (relative paths, ~/, file://, https://).
  markdownPreview(cx) {
    const text = this.code.value();
    if (!onMac(this.on) || isWindowsPath(this.file)) return TextView.markdown("ft-md-view", text);
    const dir = this.file.slice(0, this.file.lastIndexOf("/")) || "/";
    if (!this.mdp || this.mdp.dir !== dir) this.mdp = new MdPreview(dir, this.on);
    return this.mdp.render(text, cx);
  }

  render(cx) {
    this.syncDocument();
    this.watchDisk(cx);
    this.refreshEditorStyle(cx);
    const t = theme(), md = ["md", "markdown"].includes(this.ext);
    // theme switched (light/dark, another theme): re-derive the selection color
    if (this.code && this.selKey !== `${t.background}/${t.selection}`) {
      this.selKey = `${t.background}/${t.selection}`;
      cx.spawn(async (cx) => { await exec("true", []); this.applySelection(cx); cx.notify(); });
    }
    const btn = (id, label, on, active) => div().id(id).px(8).py(3).rounded(radius(6)).text_size(fontSize("fileTab.action")).cursor_pointer()
      .text_color(active ? t.foreground : t.muted).when(active, (el) => el.bg(t.selected))
      .when(style("agency"), (el) => el.font_family(appearance().fonts.mono))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(on).child(label);
    const dir = !this.file ? "" : isWindowsPath(this.file) ? tilde(parent(this.file)) : this.file.slice(0, this.file.lastIndexOf("/")).replace(/^\/Users\/[^/]+/, "~");

    return v_flex().id("file-tab").relative().track_focus(this.h).size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(fontSize("fileTab.body"))
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.mdEdit) { this.finishEdit(); cx.stop_propagation(); cx.notify(); return; }
        if (e.key === "escape" && this.openMenu) { this.openMenu = false; cx.stop_propagation(); cx.notify(); return; }
        if (e.key === "escape" && this.renaming) { this.renaming.release(); this.renaming = null; cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(metric("fileTab.toolbar")).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child((() => { const g = fileGlyph(t, this.file ? base(this.file) : "", false); return svg(g.path).size(g.size).flex_none().text_color(g.color === t.muted ? t.dim : g.color); })())
        .child(this.renaming
          ? h_flex().w(320).h(metric("fileTab.input")).px(8).rounded(radius(6)).border_1().border_color(t.accent).bg(t.background).items_center()
              .child(Input.new(this.renaming).flex_1().h_full().text_size(fontSize("fileTab.body")).text_color(t.foreground))
          : div().id("ft-name").when(Boolean(this.file) && !this.removed, el => el.drag_paths([this.file], { on: this.on })).flex_none().max_w(360).truncate().font_weight(appearance().weights.semibold).cursor_pointer().rounded(radius(5)).px(4)
              .hover((s) => s.bg(t.hover)).on_click((e, cx) => { if (e.click_count >= 2) this.startRename(cx); })
              .child((this.dirty() ? "● " : "") + (this.file ? base(this.file) : "")))
        .child(div().flex_1().min_w(0).truncate().text_size(fontSize("fileTab.meta")).text_color(t.dim).child((this.on ? `${this.on}:` : "") + dir))
        .when(Boolean(this.saveError), (el) => el.child(div().text_size(fontSize("fileTab.meta")).text_color(t.blocked).child(this.saveError)))
        .when(md && Boolean(this.code) && mdEditorOn(), (el) => el.children(MD_MODES.map(([m, en, ru]) => btn(`ft-mode-${m}`, L(en, ru), (_e, cx) => this.setMode(m, cx), this.mode === m))))
        .when(md && Boolean(this.code) && !mdEditorOn(), (el) => el
          .child(btn("ft-edit", L("Text", "Текст"), (_e, cx) => { this.preview = false; cx.notify(); }, !this.preview))
          .child(btn("ft-prev", L("Preview", "Превью"), (_e, cx) => { this.preview = true; cx.notify(); }, this.preview)))
        .when(Boolean(this.code) && this.editable && !this.removed, (el) => el.child(btn("ft-save", this.saving ? L("Saving…", "Сохраняю…") : this.dirty() ? L(`Save ${shortcut("⌘S", "Ctrl+S")}`, `Сохранить ${shortcut("⌘S", "Ctrl+S")}`) : L("Saved", "Сохранено"), (_e, cx) => this.save(cx), this.dirty())))
        .when(Boolean(this.code) && !this.editable, (el) => el.child(div().text_size(fontSize("fileTab.hint")).text_color(t.dim).child(L("read only", "только чтение"))))
        .when(!this.on, (el) => el.child(btn("ft-open", L("Open in ▾", "Открыть в ▾"), (_e, cx) => { this.openMenu = !this.openMenu; cx.notify(); }, this.openMenu))))
      .when(Boolean(this.removed), el => el.child(div().px(14).py(8).text_color(t.blocked).child(L("The file was moved to the Trash. The tab keeps its contents for viewing.", "Файл перемещён в корзину. Содержимое вкладки сохранено для просмотра."))))
      .child(this.code
        ? (md && mdEditorOn() ? this.markdownBody(cx) : this.preview
          ? div().id("ft-md").flex_1().min_h(0).overflow_y_scrollbar().px(28).py(18).child(this.markdownPreview(cx))
          : div().id("ft-editor").flex_1().min_h(0).px(6)
              .on_mouse_down("left", (_e, cx) => this.applySelection(cx, true))
              .on_modifiers_changed((e, cx) => { if (e.modifiers?.shift) this.applySelection(cx, true); })
              .child(Editor.new(this.code).size_full()))
        : div().p(16).text_color(this.error ? t.blocked : t.dim).child(this.error ?? L("Opening…", "Открываю…")))
      // the "Открыть в" dropdown: a small box under the button, over the text
      .when(this.openMenu && !this.on, (el) => el.child(
        v_flex().id("ft-menu").absolute().top(38).right(12).w(170).p(4).gap(2)
          .rounded(radius(9)).border_1().border_color(t.border).bg(t.popover).shadow_lg()
          .on_mouse_down_out((_e, cx) => { this.openMenu = false; cx.notify(); })
          .children(OPEN_IN.map((a) => h_flex().id(`ft-in-${a.id}`).h(metric("fileTab.menuRow")).px(8).gap(9).items_center().rounded(radius(6)).cursor_pointer()
            .text_size(fontSize("fileTab.body")).text_color(t.foreground).hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { this.openMenu = false; this.openIn(a); cx.notify(); })
            .child(this.appIcons?.[a.id] ? image(this.appIcons[a.id]).size(18).flex_none() : svg(a.icon).size(18).flex_none())
            .child(a.label)))));
  }
}
