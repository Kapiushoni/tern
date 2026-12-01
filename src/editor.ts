import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { CodeEditor } from "./cm";
import { isImage } from "./attach";
import { t, tx } from "./i18n";
import { CONVERT_EXT, DOCX_EXT, SHEET_EXT, renderDocx, renderSheet } from "./office";

const baseName = (p: string) => p.split(/[\\/]/).pop() || p;
const isMarkdown = (p: string) => /\.(md|markdown)$/i.test(p);
const isHtml = (p: string) => /\.html?$/i.test(p);
const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv)$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus)$/i;
/** Files shown by the webview itself rather than read as text. */
function mediaKind(p: string): "image" | "video" | "audio" | "pdf" | null {
  if (isImage(p)) return "image";
  if (VIDEO_EXT.test(p)) return "video";
  if (AUDIO_EXT.test(p)) return "audio";
  if (/\.pdf$/i.test(p)) return "pdf";
  return null;
}
const isOffice = (p: string) => DOCX_EXT.test(p) || SHEET_EXT.test(p) || CONVERT_EXT.test(p);
/** Files with a second, rendered view. */
const hasPreview = (p: string) => isMarkdown(p) || isHtml(p);

export interface OpenOptions {
  focus?: boolean;
  /** Jump to this place (1-based line). */
  at?: { line: number; col: number; len: number };
  /** Open the rendered view (HTML preview / Markdown) rather than the text. */
  preview?: boolean;
}
const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type Mode = "code" | "preview" | "image" | "message";

/**
 * The file panel to the right of the terminal: code with highlighting (CodeMirror), images, and
 * Markdown with a text / preview switch. Saves with Ctrl+S, follows changes made on disk and asks
 * before throwing away unsaved edits.
 */
export class Editor {
  path: string | null = null;
  private mtime = 0;
  private code: CodeEditor | null = null;
  private dirty = false;
  private mode: Mode = "code";
  /** Text as last loaded or saved, to tell a real disk change from our own save. */
  private savedText = "";
  /** A question shown in the bar; resolved by its buttons. */
  private pending: ((choice: string) => void) | null = null;

  private head: HTMLElement;
  private nameEl: HTMLElement;
  private dirEl: HTMLElement;
  private modeBtn: HTMLButtonElement;
  private bar: HTMLElement;
  private body: HTMLElement;

  /** Opened, closed or saved: the session remembers the open file. */
  onChange: () => void = () => {};
  /** Saved by the user (for plugins). */
  onSaved: (path: string) => void = () => {};
  /** Extra editor features for a file (a language server's). */
  extensionFor: (path: string) => Promise<import("@codemirror/state").Extension> = async () => [];
  /** The folder an HTML preview is served from (its project), for root-relative links. */
  previewRoot: (path: string) => string = (p) => p.replace(/[\\/][^\\/]*$/, "");
  /** The folder the HTML preview serves, while one is shown. */
  private servedRoot: string | null = null;
  private reloadTimer = 0;

  constructor(private panel: HTMLElement) {
    this.head = panel.querySelector(".ed-head")!;
    this.nameEl = panel.querySelector(".ed-name")!;
    this.dirEl = panel.querySelector(".ed-dir")!;
    this.modeBtn = panel.querySelector(".ed-mode")!;
    this.bar = panel.querySelector(".ed-bar")!;
    this.body = panel.querySelector(".ed-body")!;

    panel.querySelector(".ed-close")!.addEventListener("click", () => this.close());
    this.modeBtn.addEventListener("click", () => this.toggleMode());
    this.bar.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("[data-choice]");
      if (!b || !this.pending) return;
      const done = this.pending;
      this.pending = null;
      this.hideBar();
      done(b.dataset.choice!);
    });
    // Esc closes the panel, unless CodeMirror's search panel is open (Esc closes that first).
    panel.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || panel.querySelector(".cm-search")) return;
      e.preventDefault();
      this.close();
    });
  }

  get isOpen() {
    return this.path !== null;
  }

  async open(path: string, opts: OpenOptions = {}) {
    if (this.path && samePath(this.path, path)) {
      if (opts.at && this.mode === "preview") await this.toggleMode();
      else if (opts.preview && this.mode === "code") await this.toggleMode();
      if (opts.at) this.code?.goto(opts.at.line, opts.at.col, opts.at.len);
      if (opts.focus !== false) this.focus();
      return;
    }
    if (!(await this.confirmLeave())) return;
    this.teardown();
    this.path = path;
    this.panel.hidden = false;
    document.getElementById("app")!.classList.add("with-editor");
    this.nameEl.textContent = baseName(path);
    this.dirEl.textContent = path.slice(0, path.length - baseName(path).length).replace(/[\\/]$/, "");
    this.head.title = path;
    this.modeBtn.hidden = !hasPreview(path);

    const media = mediaKind(path);
    if (isOffice(path)) {
      this.mode = "image";
      await this.showOffice(path);
    } else if (media) {
      // Streamed by the asset protocol (with range requests), so size does not matter.
      this.mode = "image";
      const src = convertFileSrc(path) + `?t=${Date.now()}`;
      let el: HTMLElement;
      if (media === "pdf") {
        const f = document.createElement("iframe");
        f.className = "pdf-preview";
        f.src = src;
        el = f;
      } else {
        const m = document.createElement(media === "image" ? "img" : media);
        m.className = "ed-image";
        m.setAttribute("src", src);
        if (media !== "image") {
          (m as HTMLMediaElement).controls = true;
          (m as HTMLMediaElement).preload = "metadata";
        }
        m.onerror = () =>
          this.message(media === "image" ? t("Can't show this image.") : t("Can't play this file (format not supported)."));
        el = m;
      }
      this.body.replaceChildren(el);
    } else {
      const preview = !opts.at && (opts.preview || isMarkdown(path));
      await this.load(preview ? "preview" : "code", opts.focus !== false);
      if (opts.at && this.path === path) this.code?.goto(opts.at.line, opts.at.col, opts.at.len);
    }
    this.onChange();
  }

  /** Loads the file's text into the code view or the Markdown preview. */
  private async load(mode: "code" | "preview", focus: boolean) {
    const path = this.path!;
    let file: { text: string; mtime: number };
    try {
      file = await invoke("read_text", { path });
    } catch (err) {
      const e = String(err);
      this.message(
        e === "too-large" ? t("This file is too big to open here (over 50 MB).")
          : e === "binary" ? t("This is not a text file.")
          : t("Can't open the file: {error}", { error: e }),
      );
      return;
    }
    if (this.path !== path) return;
    this.mtime = file.mtime;
    this.savedText = file.text;
    this.setDirty(false);
    if (mode === "preview") {
      await this.showPreview(file.text);
    } else {
      await this.showCode(file.text);
      if (focus) this.focus();
    }
  }

  private async showCode(text: string) {
    const path = this.path!;
    const [{ createEditor }, extra] = await Promise.all([import("./cm"), this.extensionFor(path).catch(() => [])]);
    if (this.path !== path) return;
    this.code?.destroy();
    this.body.replaceChildren();
    this.code = await createEditor(this.body, path, text, {
      save: () => this.save(),
      change: () => this.setDirty(this.code!.text() !== this.savedText),
    }, extra);
    this.mode = "code";
    tx(this.modeBtn, "preview");
  }

  private async showPreview(text: string) {
    if (isHtml(this.path!)) return this.showHtml();
    const [{ marked }, { default: DOMPurify }] = await Promise.all([import("marked"), import("dompurify")]);
    // Sanitised: a Markdown file must never be able to run script inside Tern.
    const html = DOMPurify.sanitize(await marked.parse(text), { USE_PROFILES: { html: true } });
    const div = document.createElement("div");
    div.className = "md-preview";
    div.innerHTML = html;
    div.tabIndex = -1;
    // Links would navigate Tern's own window away: ignore them for now.
    div.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("a")) e.preventDefault();
    });
    this.code?.destroy();
    this.code = null;
    this.body.replaceChildren(div);
    this.mode = "preview";
    tx(this.modeBtn, "text");
  }

  /** The page as a browser shows it, from Tern's local preview server. */
  private async showHtml() {
    const path = this.path!;
    const root = this.previewRoot(path);
    let url: string;
    try {
      url = await invoke<string>("preview_url", { root, file: path });
    } catch (err) {
      this.message(t("Can't preview this page: {error}", { error: String(err) }));
      return;
    }
    if (this.path !== path) return;
    const frame = document.createElement("iframe");
    frame.className = "html-preview";
    // Its own origin (127.0.0.1), so the page can't reach into Tern; no pop-up windows.
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-same-origin allow-modals");
    frame.src = url;
    this.code?.destroy();
    this.code = null;
    this.body.replaceChildren(frame);
    this.servedRoot = root;
    this.mode = "preview";
    tx(this.modeBtn, "text");
  }

  private async toggleMode() {
    if (!this.path) return;
    if (this.mode === "preview") {
      await this.showCode(this.savedText);
      this.focus();
    } else if (this.mode === "code") {
      if (this.dirty) await this.save();
      if (!this.dirty) await this.showPreview(this.code?.text() ?? this.savedText);
    }
  }

  /** Word documents and spreadsheets, read-only (see office.ts). */
  private async showOffice(path: string) {
    const still = () => this.path === path;
    const loading = document.createElement("div");
    loading.className = "ed-message";
    loading.textContent = t("Opening…");
    // A reload after a change on disk keeps the old view until the new one is ready.
    if (!this.body.querySelector(".office-host, .pdf-preview")) this.body.replaceChildren(loading);
    try {
      if (CONVERT_EXT.test(path)) {
        const pdf = await invoke<string>("office_to_pdf", { path });
        if (!still()) return;
        const f = document.createElement("iframe");
        f.className = "pdf-preview";
        f.src = convertFileSrc(pdf);
        this.body.replaceChildren(f);
        return;
      }
      const res = await fetch(convertFileSrc(path) + `?t=${Date.now()}`);
      if (!res.ok) throw new Error(`${res.status}`);
      const data = await res.arrayBuffer();
      if (!still()) return;
      const host = document.createElement("div");
      host.className = "office-host";
      if (DOCX_EXT.test(path)) await renderDocx(host, data);
      else await renderSheet(host, data);
      if (still()) this.body.replaceChildren(host);
    } catch (err) {
      if (!still()) return;
      this.message(
        String(err) === "no-converter"
          ? t("To open .doc files, Microsoft Word or LibreOffice must be installed.")
          : t("Can't open the file: {error}", { error: String(err) }),
      );
    }
  }

  private message(text: string) {
    this.code?.destroy();
    this.code = null;
    this.mode = "message";
    const m = document.createElement("div");
    m.className = "ed-message";
    m.textContent = text;
    this.body.replaceChildren(m);
  }

  /** Types text at the cursor of the open file (voice input). False if no code view is open. */
  insertText(text: string): boolean {
    if (!this.code) return false;
    this.code.insert(text);
    return true;
  }

  focus() {
    if (this.code) this.code.view.focus();
    else this.body.querySelector<HTMLElement>(".md-preview, .html-preview")?.focus();
  }

  async save(force = false): Promise<boolean> {
    if (!this.path || !this.code) return false;
    const text = this.code.text();
    try {
      this.mtime = await invoke<number>("write_text", {
        path: this.path,
        text,
        expectedMtime: force ? null : this.mtime,
      });
      this.savedText = text;
      this.setDirty(this.code.text() !== text);
      this.onChange();
      this.onSaved(this.path);
      return true;
    } catch (err) {
      if (String(err) === "changed-on-disk") {
        const c = await this.ask(t("The file was changed on disk since you opened it."), [
          ["overwrite", t("Overwrite with mine")],
          ["reload", t("Load theirs")],
          ["cancel", t("Cancel")],
        ]);
        if (c === "overwrite") return this.save(true);
        if (c === "reload") await this.reloadFromDisk();
        return false;
      }
      await this.ask(t("Could not save: {error}", { error: String(err) }), [["ok", t("OK")]]);
      return false;
    }
  }

  /** Called with the paths the watcher reports. */
  async onDiskChange(paths: string[]) {
    if (this.path && this.mode === "preview" && isHtml(this.path) && this.servedRoot) {
      const root = this.servedRoot.toLowerCase();
      if (paths.some((p) => p.toLowerCase().startsWith(root))) {
        clearTimeout(this.reloadTimer);
        this.reloadTimer = window.setTimeout(() => {
          const f = this.body.querySelector<HTMLIFrameElement>(".html-preview");
          if (f) f.src = f.src;
        }, 150);
      }
    }
    if (!this.path || !paths.some((p) => samePath(p, this.path!))) return;
    if (this.mode === "image" && isOffice(this.path)) {
      // Redrawn once the writes settle (a program saving a workbook writes it in several steps).
      const path = this.path;
      clearTimeout(this.reloadTimer);
      this.reloadTimer = window.setTimeout(() => {
        if (this.path === path) this.showOffice(path);
      }, 400);
      return;
    }
    if (this.mode === "image") {
      // Only images reload: restarting a video or PDF on every write would be annoying.
      const img = this.body.querySelector<HTMLImageElement>("img");
      if (img) img.src = convertFileSrc(this.path) + `?t=${Date.now()}`;
      return;
    }
    let file: { text: string; mtime: number };
    try {
      file = await invoke("read_text", { path: this.path });
    } catch {
      return; // deleted or unreadable: keep what is shown; saving will recreate it
    }
    if (file.text === this.savedText) {
      this.mtime = file.mtime; // our own save, or no real change
      return;
    }
    if (!this.dirty) {
      this.apply(file);
      return;
    }
    const c = await this.ask(t("The file changed on disk, and you have unsaved edits."), [
      ["theirs", t("Load the new version")],
      ["mine", t("Keep mine")],
    ]);
    if (c === "theirs") this.apply(file);
  }

  private apply(file: { text: string; mtime: number }) {
    this.mtime = file.mtime;
    this.savedText = file.text;
    if (this.mode === "code" && this.code) this.code.replace(file.text);
    else if (this.mode === "preview" && !isHtml(this.path!)) this.showPreview(file.text);
    this.setDirty(false);
  }

  private async reloadFromDisk() {
    if (!this.path) return;
    try {
      this.apply(await invoke("read_text", { path: this.path }));
    } catch {
      /* gone: keep the buffer */
    }
  }

  /** Before switching files or closing: false if the user wants to stay. */
  private async confirmLeave(): Promise<boolean> {
    if (!this.dirty) return true;
    const c = await this.ask(t("Save changes to {name}?", { name: baseName(this.path!) }), [
      ["save", t("Save")],
      ["discard", t("Don't save")],
      ["cancel", t("Cancel")],
    ]);
    if (c === "save") return this.save();
    return c === "discard";
  }

  /** The code view of the open file, if it shows code. */
  get view() {
    return this.code?.view ?? null;
  }

  async close() {
    if (!this.path || !(await this.confirmLeave())) return;
    this.teardown();
    this.path = null;
    this.panel.hidden = true;
    document.getElementById("app")!.classList.remove("with-editor");
    this.onChange();
  }

  private teardown() {
    this.servedRoot = null;
    this.code?.destroy();
    this.code = null;
    this.body.replaceChildren();
    this.hideBar();
    this.setDirty(false);
  }

  private setDirty(on: boolean) {
    this.dirty = on;
    this.panel.classList.toggle("dirty", on);
    // The header can be a window's title bar, outside the panel, in window mode.
    this.head.classList.toggle("dirty", on);
  }

  private ask(text: string, choices: [string, string][]): Promise<string> {
    this.pending?.("cancel");
    const msg = document.createElement("span");
    msg.textContent = text;
    const buttons = choices.map(([id, label]) => {
      const b = document.createElement("button");
      b.dataset.choice = id;
      b.textContent = label;
      return b;
    });
    this.bar.replaceChildren(msg, ...buttons);
    this.bar.hidden = false;
    buttons[0]?.focus();
    return new Promise((resolve) => (this.pending = resolve));
  }

  private hideBar() {
    this.bar.hidden = true;
    this.bar.replaceChildren();
  }
}
