/**
 * Office files in the file panel, read-only: Word (.docx) laid out as pages by docx-preview, and
 * spreadsheets (.xlsx, .xls, .ods…) as a table per sheet by SheetJS. Both libraries are loaded
 * only when such a file is first opened. Old .doc files are converted to PDF by the backend.
 */
import { t } from "./i18n";
import { openUrl } from "./terminal";

export const DOCX_EXT = /\.(docx|docm|dotx|dotm)$/i;
export const SHEET_EXT = /\.(xlsx|xlsm|xltx|xltm|xlsb|xls|ods)$/i;
/** Formats only Word or LibreOffice can read: shown as the PDF they make. */
export const CONVERT_EXT = /\.(doc|dot|rtf|odt)$/i;

/** Rows and columns drawn per sheet: more would freeze the panel on a huge workbook. */
const MAX_ROWS = 5000;
const MAX_COLS = 200;

/** Links in a document open in the browser; any other click on one does nothing. */
function guardLinks(root: HTMLElement) {
  root.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#")) return; // a bookmark inside the document
    e.preventDefault();
    openUrl(href);
  });
}

export async function renderDocx(host: HTMLElement, data: ArrayBuffer) {
  const { renderAsync } = await import("docx-preview");
  const wrap = document.createElement("div");
  wrap.className = "docx-view";
  host.replaceChildren(wrap);
  await renderAsync(data, wrap, undefined, {
    className: "docx",
    inWrapper: true,
    breakPages: true,
    ignoreLastRenderedPageBreak: true,
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    useBase64URL: true,
  });
  guardLinks(wrap);
}

/** "A", "B", … "Z", "AA"… */
function colName(c: number) {
  let s = "";
  for (c++; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
  return s;
}

export async function renderSheet(host: HTMLElement, data: ArrayBuffer) {
  const XLSX = await import("xlsx");
  const wb = XLSX.read(data, { type: "array", cellDates: true, dense: false });

  const view = document.createElement("div");
  view.className = "sheet-view";
  const grid = document.createElement("div");
  grid.className = "sheet-grid";
  const tabs = document.createElement("div");
  tabs.className = "sheet-tabs";
  view.append(grid, tabs);
  host.replaceChildren(view);

  const show = (name: string) => {
    for (const b of tabs.children) b.classList.toggle("active", (b as HTMLElement).dataset.name === name);
    grid.replaceChildren(table(XLSX, wb.Sheets[name]));
    grid.scrollTo(0, 0);
  };
  for (const name of wb.SheetNames) {
    const b = document.createElement("button");
    b.textContent = name;
    b.dataset.name = name;
    b.addEventListener("click", () => show(name));
    tabs.append(b);
  }
  tabs.hidden = wb.SheetNames.length < 2;
  if (wb.SheetNames.length) show(wb.SheetNames[0]);
  else grid.textContent = t("This workbook has no sheets.");
}

type XLSXModule = typeof import("xlsx");
type Sheet = import("xlsx").WorkSheet;

function table(XLSX: XLSXModule, ws: Sheet | undefined): HTMLElement {
  const box = document.createElement("div");
  if (!ws || !ws["!ref"]) {
    box.className = "sheet-empty";
    box.textContent = t("This sheet is empty.");
    return box;
  }
  const full = XLSX.utils.decode_range(ws["!ref"]);
  const r0 = full.s.r, c0 = full.s.c;
  const r1 = Math.min(full.e.r, r0 + MAX_ROWS - 1);
  const c1 = Math.min(full.e.c, c0 + MAX_COLS - 1);

  // Merged cells: the top-left one spans, the others are not drawn.
  const span = new Map<string, { rows: number; cols: number }>();
  const hidden = new Set<string>();
  for (const m of ws["!merges"] ?? []) {
    span.set(`${m.s.r},${m.s.c}`, { rows: m.e.r - m.s.r + 1, cols: m.e.c - m.s.c + 1 });
    for (let r = m.s.r; r <= m.e.r; r++) for (let c = m.s.c; c <= m.e.c; c++) if (r !== m.s.r || c !== m.s.c) hidden.add(`${r},${c}`);
  }

  const tbl = document.createElement("table");
  const head = tbl.createTHead().insertRow();
  head.append(document.createElement("th"));
  for (let c = c0; c <= c1; c++) {
    const th = document.createElement("th");
    th.textContent = colName(c);
    head.append(th);
  }
  const body = tbl.createTBody();
  for (let r = r0; r <= r1; r++) {
    const tr = body.insertRow();
    const th = document.createElement("th");
    th.textContent = String(r + 1);
    tr.append(th);
    for (let c = c0; c <= c1; c++) {
      const k = `${r},${c}`;
      if (hidden.has(k)) continue;
      const td = tr.insertCell();
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell) {
        td.textContent = cell.w ?? (cell.v instanceof Date ? cell.v.toLocaleString() : String(cell.v ?? ""));
        if (cell.t === "n" || cell.t === "d") td.className = "num";
        if (cell.f) td.title = "=" + cell.f;
      }
      const s = span.get(k);
      if (s) {
        td.rowSpan = s.rows;
        td.colSpan = s.cols;
      }
    }
  }
  box.className = "sheet-table";
  box.append(tbl);
  if (r1 < full.e.r || c1 < full.e.c) {
    const note = document.createElement("div");
    note.className = "sheet-note";
    note.textContent = t("Showing the first {rows} rows and {cols} columns.", { rows: r1 - r0 + 1, cols: c1 - c0 + 1 });
    box.append(note);
  }
  return box;
}
