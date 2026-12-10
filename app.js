import {
  readLbx,
  sheetToSvg,
  sheetNotes,
  textRows,
  csvCell,
  textOverflows,
  LbxError,
  LIMITS,
} from "./core.js";
import { measure, decodeImages, svgToPng } from "./render.js";

const $ = (id) => document.getElementById(id);
const fileInput = $("file");
const out = $("out");
const dpiSel = $("dpi");

let current = null; // { name, sheets, title, hrefs: Map, svgs: [] }
let runId = 0;
let previewUrls = [];
const MAX_SVG_CHARS = 150 * 1024 * 1024;

function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function baseName(name) {
  return (
    name
      .replace(/\.lbx$/i, "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
      .slice(0, 120) || "label"
  );
}

function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

function mm(v) {
  return ((v * 25.4) / 72).toFixed(1);
}

async function show(file) {
  const id = ++runId;
  current = null;
  for (const u of previewUrls) URL.revokeObjectURL(u);
  previewUrls = [];
  out.innerHTML = '<div class="empty">Reading…</div>';
  try {
    if (!/\.lbx$/i.test(file.name) && !/zip/.test(file.type))
      throw new LbxError("Please choose a .lbx file saved by Brother P-touch Editor 5 or later.");
    if (file.size > LIMITS.maxFileBytes) throw new LbxError("The file is too large (limit 60 MB).");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (id !== runId) return;
    const res = await readLbx(bytes);
    if (id !== runId) return;
    const dec = await decodeImages(res.images, () => id === runId);
    if (!dec || id !== runId) return;
    const hrefs = dec.hrefs;
    const badImages = dec.bad;
    const sheets = res.sheets;
    // Previews are made one sheet at a time with a total size budget; export SVGs are made on demand.
    const previews = [];
    let svgChars = 0;
    for (const s of sheets) {
      const svg = sheetToSvg(s, measure, (n) => hrefs.get(n) || null, { preview: true });
      svgChars += svg.length;
      if (svgChars > MAX_SVG_CHARS)
        throw new LbxError("This file is too large to preview in the browser (too many pictures or sheets).");
      previews.push(svg);
    }
    const svgs = { get: (i) => sheetToSvg(sheets[i], measure, (n) => hrefs.get(n) || null) };
    current = { name: file.name, sheets, title: res.title, hrefs, svgs };
    const parts = [];
    parts.push(`<div class="sum"><div><b>${sheets.length}</b>sheet${sheets.length === 1 ? "" : "s"}</div>`);
    const nobj = sheets.reduce((a, s) => a + s.objects.length, 0);
    parts.push(`<div><b>${nobj}</b>objects</div>`);
    parts.push(`<div><b>${res.images.size}</b>images</div></div>`);
    if (res.title) parts.push(`<p class="ln">Title: ${esc(res.title)}</p>`);
    sheets.forEach((s, i) => {
      const notes = sheetNotes(s, res.images);
      if (textOverflows(s, measure))
        notes.push(
          "Some text extends beyond its original text box or the label boundary. Check the preview before downloading.",
        );
      if (badImages.length)
        notes.push("These images could not be decoded and are not drawn: " + badImages.join(", "));
      const url = URL.createObjectURL(new Blob([previews[i]], { type: "image/svg+xml" }));
      previewUrls.push(url);
      parts.push(
        `<div class="sheet"><h3>${sheets.length > 1 ? "Sheet " + (i + 1) + (s.name ? " — " + esc(s.name) : "") : "Preview"}</h3>`,
      );
      parts.push(
        `<p class="ln">Tape ${mm(s.tapeWidth)} mm · length ${mm(s.landscape ? s.width : s.height)} mm${s.autoLength ? " (auto length)" : ""}${s.printer ? " · made for " + esc(s.printer) : ""}</p>`,
      );
      const pw = Math.round(Math.max(240, s.width * 3));
      parts.push(
        `<div class="pv"><img alt="Label preview" src="${url}" style="width:min(100%,${pw}px)"></div>`,
      );
      for (const n of notes) parts.push(`<div class="note warn">${esc(n)}</div>`);
      parts.push(
        `<div class="row"><button type="button" data-png="${i}">Download PNG</button><button type="button" class="ghost" data-svg="${i}">Download SVG</button></div></div>`,
      );
    });
    const rows = textRows(sheets);
    parts.push(
      `<div class="row"><button type="button" class="ghost" id="csv"${rows.length ? "" : " disabled"}>Download all text (CSV, ${rows.length} item${rows.length === 1 ? "" : "s"})</button></div>`,
    );
    parts.push(
      '<p class="ln">This preview reconstructs the label from the stored layout. Font substitution, text positioning and spacing may differ from P-touch Editor. Check the result before printing.</p>',
    );
    out.innerHTML = parts.join("");
  } catch (e) {
    if (id !== runId) return;
    const msg = e instanceof LbxError ? e.message : "The file could not be read: " + (e.message || String(e));
    out.innerHTML = `<div class="error">${esc(msg)}</div>`;
  }
}

out.addEventListener("click", async (ev) => {
  const t = ev.target.closest("button");
  if (!t || !current) return;
  // Take everything needed now, so choosing another file meanwhile cannot mix two files.
  const cur = current;
  const base = baseName(cur.name);
  const dpi = +dpiSel.value;
  try {
    if (t.dataset.png !== undefined) {
      const i = +t.dataset.png;
      const s = cur.sheets[i];
      const svg = cur.svgs.get(i);
      const name = `${base}${cur.sheets.length > 1 ? "-" + (i + 1) : ""}-${dpi}dpi.png`;
      t.disabled = true;
      const blob = await svgToPng(svg, s.width, s.height, dpi);
      if (current !== cur) return;
      download(blob, name);
    } else if (t.dataset.svg !== undefined) {
      const i = +t.dataset.svg;
      download(
        new Blob([cur.svgs.get(i)], { type: "image/svg+xml" }),
        `${base}${cur.sheets.length > 1 ? "-" + (i + 1) : ""}.svg`,
      );
    } else if (t.id === "csv") {
      const rows = textRows(cur.sheets);
      const csv =
        "\ufeffsheet,x_mm,y_mm,text\r\n" +
        rows.map((r) => [r.sheet, mm(r.x), mm(r.y), csvCell(r.text)].join(",")).join("\r\n") +
        "\r\n";
      download(new Blob([csv], { type: "text/csv" }), `${base}-text.csv`);
    }
  } catch (e) {
    if (current === cur) alertBox(e.message || String(e));
  } finally {
    t.disabled = false;
  }
});

function alertBox(msg) {
  const d = document.createElement("div");
  d.className = "error";
  d.textContent = msg;
  out.prepend(d);
}

fileInput.addEventListener("change", () => {
  const f = fileInput.files[0];
  if (f) show(f);
});

const drop = $("drop");
["dragenter", "dragover"].forEach((e) =>
  drop.addEventListener(e, (ev) => {
    ev.preventDefault();
    drop.classList.add("over");
  }),
);
["dragleave", "drop"].forEach((e) => drop.addEventListener(e, () => drop.classList.remove("over")));
drop.addEventListener("drop", (ev) => {
  ev.preventDefault();
  const f = ev.dataTransfer.files[0];
  if (f) show(f);
});
