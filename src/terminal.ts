import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { toast } from "./toast";
import { t } from "./i18n";

export type TermKind = "claude" | "shell";

const DARK = {
  background: "#0b0a0d",
  foreground: "#d9d4de",
  cursor: "#ff2e88",
  cursorAccent: "#0b0a0d",
  selectionBackground: "rgba(255, 46, 136, 0.30)",
  black: "#1b1820", brightBlack: "#5a5263",
  red: "#ff5c7a", brightRed: "#ff8aa0",
  green: "#5ef0a8", brightGreen: "#8cf7c3",
  yellow: "#ffcf5c", brightYellow: "#ffe08f",
  blue: "#6ab0ff", brightBlue: "#9bcaff",
  magenta: "#ff2e88", brightMagenta: "#ff6fae",
  cyan: "#4fe3e8", brightCyan: "#86eef1",
  // ANSI "white" is the secondary-text gray (hints, suggestions in Claude Code's ANSI theme);
  // bright white is the real white.
  white: "#9a93a3", brightWhite: "#ffffff",
};

/** Light: the same roles, darkened enough to read on a light background. */
const LIGHT = {
  background: "#f7f5f9",
  foreground: "#2a2530",
  cursor: "#d6006e",
  cursorAccent: "#f7f5f9",
  selectionBackground: "rgba(214, 0, 110, 0.18)",
  black: "#e4dfe9", brightBlack: "#9a93a3",
  red: "#c8102e", brightRed: "#e0314f",
  green: "#0b7a45", brightGreen: "#13995a",
  yellow: "#8f5b00", brightYellow: "#a86b00",
  blue: "#1d5fc2", brightBlue: "#2f74d8",
  magenta: "#d6006e", brightMagenta: "#e8338a",
  cyan: "#0a7c84", brightCyan: "#0e9199",
  white: "#7c7486", brightWhite: "#1d1922",
};

export type ThemeName = "dark" | "light";
let theme = DARK;

/** Hex colour → rgba() with this opacity. */
function alpha(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/**
 * Switches every terminal (and the ones opened later) to the dark or light palette. The cursor
 * and selection take the accent colour, when one is given.
 */
export function setTerminalTheme(name: ThemeName, accent?: string, extra: Record<string, string> = {}) {
  const base = name === "light" ? LIGHT : DARK;
  theme = accent ? { ...base, cursor: accent, selectionBackground: alpha(accent, name === "light" ? 0.18 : 0.3) } : { ...base };
  // Colours from theme plugins (xterm's names: background, red, brightGreen…).
  theme = { ...theme, ...extra };
  for (const s of live) s.term.options.theme = theme;
}

/** Font, history length and renderer for every terminal. */
const look = { fontFamily: '"Commit Mono", "Cascadia Mono", Consolas, monospace', fontSize: 14, scrollback: 10_000, gpu: false };

export function setTerminalOptions(o: { font: string; size: number; scrollback: number; gpu: boolean }) {
  const family = `"${o.font.replace(/"/g, "")}", "Commit Mono", "Cascadia Mono", Consolas, monospace`;
  const fontChanged = family !== look.fontFamily || o.size !== look.fontSize;
  Object.assign(look, { fontFamily: family, fontSize: o.size, scrollback: o.scrollback, gpu: o.gpu });
  for (const s of live) {
    s.term.options.scrollback = o.scrollback;
    if (fontChanged) {
      s.term.options.fontFamily = family;
      s.term.options.fontSize = o.size;
      s.refit();
    }
  }
}

/** Size of the last terminal that was measured: a good guess for tabs not yet on screen. */
let lastSize = { cols: 100, rows: 30 };
const live = new Set<TermSession>();

/** One terminal panel bound to one pseudo-terminal process. */
export class TermSession {
  readonly term: Terminal;
  private fit = new FitAddon();
  private id: number | null = null;
  private resizeTimer = 0;
  private observer: ResizeObserver;
  private opened = false;
  /** Typed input (and xterm's replies to terminal queries) that arrived before the process id. */
  private pending: string[] = [];
  /** Output seen so far (only the start is kept), e.g. to spot a failed resume. */
  onOutput: (text: string) => void = () => {};

  /** Called for every chunk the user types (after it is sent to the process). */
  onInput: (data: string) => void = () => {};

  /** Sees every key event first; returning false stops xterm from handling it. */
  onKey: (e: KeyboardEvent) => boolean = () => true;

  constructor(
    private host: HTMLElement,
    onExit: () => void,
  ) {
    this.term = new Terminal({
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: look.scrollback,
      allowProposedApi: true,
      theme,
      // OSC 8 links (Claude Code prints these): open in the browser, without xterm's confirm().
      linkHandler: { activate: (_e, uri) => openUrl(uri), allowNonHttpProtocols: true },
    });
    this.term.loadAddon(this.fit);
    this.steadyMouse();
    this.clipboardWrites();

    this.term.onData((data) => {
      data = this.dropOtherButtons(data);
      if (!data) return;
      this.send(data);
      if (this.id !== null) this.onInput(data);
    });
    // Mouse reports in the old X10 encoding are raw bytes (one per char), not text: send them as
    // bytes, or the mouse would not work in programs that ask for that encoding.
    this.term.onBinary((data) => {
      if (this.id === null) return;
      data = this.dropOtherButtons(data);
      if (!data) return;
      const bytes = Array.from(data, (c) => c.charCodeAt(0) & 0xff);
      invoke("pty_write_bytes", { id: this.id, data: bytes }).catch(() => {});
    });
    this.term.attachCustomKeyEventHandler((e) => {
      if (this.copyKey(e)) return false;
      return this.onKey(e);
    });
    this.term.registerLinkProvider({ provideLinks: (y, done) => done(urlLinks(this.term, y)) });
    this.term.registerLinkProvider({ provideLinks: (y, done) => done(pluginLinks(this.term, y)) });

    this.observer = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => this.refit(), 30);
    });
    live.add(this);
    this.onExit = onExit;
  }

  private onExit: () => void;

  /**
   * Attaches xterm to the page. Done on first show only: a terminal opened inside a hidden tab
   * cannot measure itself and may render blank. Output that arrives before is kept in its buffer.
   */
  private ensureOpen() {
    if (this.opened || this.host.offsetParent === null) return this.opened;
    this.opened = true;
    this.term.open(this.host);
    // The DOM renderer is the default: with WebGL, the whole terminal blinked blank for a frame
    // whenever the layout changed under a held mouse button (WebView2 on integrated graphics).
    // settings.json "terminal.gpu" turns WebGL on for tabs opened afterwards.
    if (look.gpu) try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.term.loadAddon(webgl);
    } catch {
      // No WebGL: xterm falls back to its DOM renderer.
    }
    this.observer.observe(this.host);
    return true;
  }

  /** `resume`: a Claude session id, "continue", or nothing for a fresh session. */
  async start(kind: TermKind, cwd: string, tab: string, resume?: string, args?: string[]): Promise<void> {
    this.kind = kind;
    const onData = new Channel<ArrayBuffer>();
    const decoder = new TextDecoder();
    let seen = 0;
    onData.onmessage = (buf) => {
      const bytes = new Uint8Array(buf);
      this.term.write(bytes);
      if (seen < 64 * 1024) {
        seen += bytes.length;
        this.onOutput(decoder.decode(bytes, { stream: true }));
      }
    };
    this.refit();
    const onExit = new Channel<number>();
    onExit.onmessage = () => this.onExit();

    this.id = await invoke<number>("pty_spawn", {
      cwd,
      kind,
      tab,
      resume: resume ?? null,
      args: args ?? null,
      cols: this.term.cols,
      rows: this.term.rows,
      onData,
      onExit,
    });
    for (const data of this.pending.splice(0)) invoke("pty_write", { id: this.id, data });
  }

  refit() {
    if (!this.ensureOpen()) {
      if (this.term.cols !== lastSize.cols || this.term.rows !== lastSize.rows) {
        this.term.resize(lastSize.cols, lastSize.rows);
      }
      return;
    }
    const before = `${this.term.cols}x${this.term.rows}`;
    this.fit.fit();
    lastSize = { cols: this.term.cols, rows: this.term.rows };
    if (before !== `${this.term.cols}x${this.term.rows}`) this.renderNow();
    if (this.id !== null && before !== `${this.term.cols}x${this.term.rows}`) {
      invoke("pty_resize", { id: this.id, cols: this.term.cols, rows: this.term.rows });
    }
  }

  /**
   * Draws the terminal right away. A resize clears the WebGL canvas and xterm would only paint it
   * on the next animation frame, so one blank frame could reach the screen (a visible blink).
   * Uses xterm internals; if they change, the normal next-frame paint still happens.
   */
  private renderNow() {
    try {
      (this.term as any)._core._renderService._renderRows(0, this.term.rows - 1);
    } catch {
      /* fine: xterm paints on the next frame anyway */
    }
  }

  /** Writes straight to the process (queued until it has started). */
  /**
   * Windows' ConPTY turns mouse reporting off and straight back on whenever a program fiddles
   * with its console mode, many times a second. Each "off" made xterm drop mouse tracking, so a
   * click landing in between was lost. An "off" now takes effect only if no "on" follows soon.
   */
  private steadyMouse() {
    const MOUSE = new Set([9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016]);
    let pending: number[] = [];
    let timer = 0;
    let replaying = false;
    const modes = (params: (number | number[])[]) => params.map((p) => (Array.isArray(p) ? p[0] : p));
    this.term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      const list = modes(params);
      if (replaying || !list.length || !list.every((m) => MOUSE.has(m))) return false;
      pending.push(...list);
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const off = pending;
        pending = [];
        replaying = true;
        this.term.write(`\x1b[?${off.join(";")}l`, () => (replaying = false));
      }, 150);
      return true; // held back for now
    });
    this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      const list = modes(params);
      if (pending.length && list.some((m) => MOUSE.has(m))) {
        // Switched back on: the "off" never happened.
        pending = pending.filter((m) => !list.includes(m));
        if (!pending.length) clearTimeout(timer);
      }
      return false; // xterm applies it as usual
    });
  }

  /**
   * OSC 52: a program puts text on the clipboard. Claude Code's full-screen view takes the mouse
   * (hover highlights, clickable rows), selects text itself and copies it this way; without this
   * handler the selection was never copied. Reading the clipboard ("?") is refused on purpose: it
   * would let any program in the terminal see what the user copied elsewhere.
   */
  private clipboardWrites() {
    this.term.parser.registerOscHandler(52, (data) => {
      const semi = data.indexOf(";");
      if (semi < 0) return true;
      const payload = data.slice(semi + 1);
      if (!payload || payload === "?") return true;
      let text: string;
      try {
        const bin = atob(payload);
        text = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
      } catch {
        return true; // not base64
      }
      if (!text) return true;
      navigator.clipboard.writeText(text).catch(() => toast(t("Could not copy")));
      return true;
    });
  }

  /**
   * Claude Code pastes the clipboard when it is sent a right or middle click (a touchpad corner or
   * a three-finger tap is enough), so a stray click typed text into the prompt. In Claude tabs those
   * clicks are not passed on: only Ctrl+V pastes. Left clicks, motion and the wheel go through.
   */
  private dropOtherButtons(data: string) {
    if (this.kind !== "claude" || !data.startsWith("\x1b[")) return data;
    const other = (b: number) => !(b & 64) && ((b & 3) === 1 || (b & 3) === 2);
    return data
      .replace(/\x1b\[<(\d+);\d+;\d+[Mm]/g, (m, b) => (other(+b) ? "" : m)) // SGR
      .replace(/\x1b\[(\d+);\d+;\d+M/g, (m, b) => (other(+b - 32) ? "" : m)) // urxvt
      .replace(/\x1b\[M([\s\S])[\s\S]{2}/g, (m, b: string) => (other(b.charCodeAt(0) - 32) ? "" : m)); // X10
  }

  private kind: TermKind | null = null;

  send(data: string) {
    if (this.id === null) this.pending.push(data);
    else invoke("pty_write", { id: this.id, data });
  }

  /** The last `lines` lines of the terminal (scrollback included), as plain text. */
  text(lines: number) {
    const buf = this.term.buffer.active;
    const end = buf.length;
    const out: string[] = [];
    for (let y = Math.max(0, end - lines); y < end; y++) out.push(buf.getLine(y)?.translateToString(true) ?? "");
    while (out.length && !out[out.length - 1].trim()) out.pop();
    return out.join("\n");
  }

  /**
   * Copying, as in Windows Terminal: Ctrl+C copies the selection when there is one (and only then;
   * with nothing selected it stays ^C, the interrupt), Ctrl+Shift+C and Ctrl+Insert always copy.
   * Returns whether the key was taken.
   */
  private copyKey(e: KeyboardEvent): boolean {
    if (!e.ctrlKey || e.altKey || e.metaKey) return false;
    const plain = e.code === "KeyC" && !e.shiftKey;
    const always = (e.code === "KeyC" && e.shiftKey) || (e.code === "Insert" && !e.shiftKey);
    if (!plain && !always) return false;
    if (plain && !this.term.hasSelection()) return false;
    if (e.type !== "keydown") return true;
    e.preventDefault();
    const text = this.term.getSelection();
    if (!text) return true;
    navigator.clipboard.writeText(text).then(
      () => this.term.clearSelection(),
      () => toast(t("Could not copy")),
    );
    return true;
  }

  /** Pastes text as if from the clipboard (bracketed when the program asked for it). */
  paste(text: string) {
    this.term.paste(text);
  }

  focus() {
    this.term.focus();
  }

  dispose() {
    live.delete(this);
    this.observer.disconnect();
    if (this.id !== null) invoke("pty_kill", { id: this.id });
    this.term.dispose();
  }
}

/** Opens a web link in the default browser. */
export function openUrl(url: string) {
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return;
  invoke("open_url", { url }).catch(() => toast(t("Could not open the link")));
}

const URL_RE = /\b(?:https?:\/\/|mailto:)[^\s<>"'`]+/gi;

/** Drops what usually ends a sentence rather than the link: "see https://x.com/a)." → "…/a". */
function trimUrl(u: string) {
  for (;;) {
    const last = u[u.length - 1];
    if (/[.,;:!?'"]/.test(last)) u = u.slice(0, -1);
    else if (last === ")" && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) u = u.slice(0, -1);
    else if (last === "]" && !u.includes("[")) u = u.slice(0, -1);
    else if (last === "}" && !u.includes("{")) u = u.slice(0, -1);
    else return u;
  }
}

/**
 * Plain web addresses become links. A long address the terminal wrapped onto several rows is
 * read as one: the rows of the whole logical line are joined first.
 */
function urlLinks(term: Terminal, y: number) {
  const buf = term.buffer.active;
  let first = y - 1;
  while (first > 0 && buf.getLine(first)?.isWrapped && y - 1 - first < 40) first--;
  let last = y - 1;
  while (buf.getLine(last + 1)?.isWrapped && last - first < 80) last++;
  // The text, and for each of its characters the cell it sits in (wide characters take two).
  let text = "";
  const at: { x: number; y: number }[] = [];
  const cell = buf.getNullCell();
  for (let r = first; r <= last; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      line.getCell(x, cell);
      if (cell.getWidth() === 0) continue;
      const ch = cell.getChars() || " ";
      for (let i = 0; i < ch.length; i++) at.push({ x: x + 1, y: r + 1 });
      text += ch;
    }
  }
  if (!text.includes(":") || text.length > 20000) return undefined;
  const links = [];
  URL_RE.lastIndex = 0;
  for (let m = URL_RE.exec(text); m; m = URL_RE.exec(text)) {
    const url = trimUrl(m[0]);
    if (url.length < 10) continue;
    const start = at[m.index];
    const end = at[m.index + url.length - 1];
    if (end.y < y || start.y > y) continue; // not on the row asked about
    links.push({
      range: { start, end },
      text: url,
      activate: () => openUrl(url),
      decorations: { underline: true, pointerCursor: true },
    });
  }
  return links.length ? links : undefined;
}

/**
 * Text plugins turn into links in every terminal ("terminal:read" permission): a pattern and what
 * to do on click.
 */
export interface LinkRule {
  owner: string;
  re: RegExp;
  onClick: (text: string) => void;
}
export const linkRules: LinkRule[] = [];

function pluginLinks(term: Terminal, y: number) {
  if (!linkRules.length) return undefined;
  const line = term.buffer.active.getLine(y - 1)?.translateToString(true);
  if (!line || line.length > 2000) return undefined;
  const links = [];
  for (const rule of linkRules) {
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = rule.re.exec(line)) && guard++ < 50) {
      if (!m[0]) {
        rule.re.lastIndex++;
        continue;
      }
      const text = m[0];
      const x = m.index + 1;
      links.push({
        range: { start: { x, y }, end: { x: x + text.length - 1, y } },
        text,
        activate: () => rule.onClick(text),
        decorations: { underline: true, pointerCursor: true },
      });
    }
  }
  return links.length ? links : undefined;
}
