// lbxview core: reads Brother P-touch Editor .lbx files (ZIP + XML) and lays them out.
// No DOM use here, so the same code runs in the browser and in Node tests.

export const LIMITS = {
  maxFileBytes: 60 * 1024 * 1024,
  maxEntries: 2000,
  maxEntryBytes: 80 * 1024 * 1024,
  maxTotalBytes: 300 * 1024 * 1024,
  maxObjects: 20000,
  maxXmlBytes: 20 * 1024 * 1024,
};

export class LbxError extends Error {}

// ---------- ZIP ----------
function u16(b, o) {
  return b[o] | (b[o + 1] << 8);
}
function u32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

async function inflateRaw(data, expected) {
  const ds = new DecompressionStream("deflate-raw");
  const out = new Blob([data]).stream().pipeThrough(ds);
  const reader = out.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > LIMITS.maxEntryBytes || (expected >= 0 && total > expected)) {
      await reader.cancel();
      throw new LbxError("A part inside the file is larger than it claims to be.");
    }
    parts.push(value);
  }
  const res = new Uint8Array(total);
  let p = 0;
  for (const v of parts) {
    res.set(v, p);
    p += v.length;
  }
  return res;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Returns { names, read(name) } for the entries of a ZIP archive (with integrity checks).
export function listZip(bytes) {
  if (bytes.length < 22) throw new LbxError("Invalid or damaged .lbx file: the file is too short to be a label file.");
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (u32(bytes, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf)
      throw new LbxError(
        "This appears to be an older label format (such as .lbl from P-touch Editor 4 or older). Only ZIP-based .lbx label files can be read.",
      );
    throw new LbxError("Invalid or damaged .lbx file: ZIP directory not found.");
  }
  const count = u16(bytes, eocd + 10);
  const cdOff = u32(bytes, eocd + 16);
  if (count > LIMITS.maxEntries) throw new LbxError("The file contains too many parts.");
  if (cdOff >= bytes.length || cdOff > eocd) throw new LbxError("The ZIP directory is damaged.");
  const entries = new Map();
  const lower = new Set();
  let p = cdOff;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || u32(bytes, p) !== 0x02014b50)
      throw new LbxError("The ZIP directory is damaged.");
    const flags = u16(bytes, p + 8);
    const method = u16(bytes, p + 10);
    const csize = u32(bytes, p + 20);
    const usize = u32(bytes, p + 24);
    const nlen = u16(bytes, p + 28);
    const xlen = u16(bytes, p + 30);
    const clen = u16(bytes, p + 32);
    const lho = u32(bytes, p + 42);
    const crc = u32(bytes, p + 16);
    const nameBytes = bytes.subarray(p + 46, p + 46 + nlen);
    const name = new TextDecoder(flags & 0x800 ? "utf-8" : "latin1").decode(nameBytes);
    p += 46 + nlen + xlen + clen;
    if (flags & 1) throw new LbxError("The file is password-protected (encrypted ZIP); it cannot be read.");
    if (usize > LIMITS.maxEntryBytes) throw new LbxError("A part inside the file is too large.");
    if (method === 0 && csize !== usize) throw new LbxError("The ZIP directory is damaged (" + name + ").");
    if (lho + 30 > cdOff || lho + 30 + csize > cdOff)
      throw new LbxError("The ZIP directory is damaged (" + name + ").");
    const key = name.toLowerCase();
    if (lower.has(key))
      throw new LbxError("The file contains the same part twice (" + name + "); it may be damaged.");
    lower.add(key);
    total += usize;
    if (total > LIMITS.maxTotalBytes) throw new LbxError("The file unpacks to too much data.");
    entries.set(name, { method, csize, usize, lho, crc, nameBytes });
  }
  if (p > eocd) throw new LbxError("The ZIP directory is damaged.");
  // Every entry's data must end before the central directory, and entries must not overlap.
  const ranges = [];
  for (const [name, e] of entries) {
    if (e.lho + 30 > cdOff || u32(bytes, e.lho) !== 0x04034b50)
      throw new LbxError("The file is damaged (" + name + ").");
    const start = e.lho + 30 + u16(bytes, e.lho + 26) + u16(bytes, e.lho + 28);
    const end = start + e.csize;
    if (end > cdOff) throw new LbxError("The file is damaged (" + name + " runs into the ZIP directory).");
    e.start = start;
    ranges.push([e.lho, end, name]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i][0] < ranges[i - 1][1])
      throw new LbxError("The file is damaged (" + ranges[i][2] + " overlaps another part).");
  const read = async (name) => {
    const e = entries.get(name);
    if (!e) return null;
    if (e.lho + 30 > bytes.length || u32(bytes, e.lho) !== 0x04034b50)
      throw new LbxError("The file is damaged (" + name + ").");
    const lnlen = u16(bytes, e.lho + 26);
    const lname = bytes.subarray(e.lho + 30, e.lho + 30 + lnlen);
    if (
      u16(bytes, e.lho + 8) !== e.method ||
      lnlen !== e.nameBytes.length ||
      !lname.every((b, i) => b === e.nameBytes[i])
    )
      throw new LbxError("The file is damaged (" + name + ": headers do not match).");
    const start = e.lho + 30 + lnlen + u16(bytes, e.lho + 28);
    if (start + e.csize > bytes.length) throw new LbxError("The file is cut off (" + name + ").");
    const data = bytes.subarray(start, start + e.csize);
    let out;
    if (e.method === 0) out = data;
    else if (e.method === 8) {
      out = await inflateRaw(data, e.usize);
      if (out.length !== e.usize) throw new LbxError("The file is damaged (" + name + ").");
    } else throw new LbxError("Unsupported compression in " + name + ".");
    if (crc32(out) !== e.crc) throw new LbxError("The file is damaged (" + name + ": checksum mismatch).");
    return out;
  };
  return { names: [...entries.keys()], read };
}

// ---------- XML ----------
const ENT = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
function decodeEntities(s) {
  if (s.indexOf("&") < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENT[e] ?? m;
  });
}

// Small non-validating XML parser: elements, attributes, text, CDATA. Enough for P-touch files.
export function parseXml(src) {
  if (src.length > LIMITS.maxXmlBytes) throw new LbxError("The label description is too large.");
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  const n = src.length;
  let nodes = 0;
  while (i < n) {
    const lt = src.indexOf("<", i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i) stack[stack.length - 1].text += decodeEntities(src.slice(i, textEnd));
    if (lt < 0) break;
    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      if (e < 0) throw new LbxError("The label description is damaged (comment).");
      i = e + 3;
    } else if (src.startsWith("<![CDATA[", lt)) {
      const e = src.indexOf("]]>", lt + 9);
      if (e < 0) throw new LbxError("The label description is damaged (CDATA).");
      stack[stack.length - 1].text += src.slice(lt + 9, e);
      i = e + 3;
    } else if (src[lt + 1] === "?" || src[lt + 1] === "!") {
      const e = src.indexOf(">", lt);
      if (e < 0) throw new LbxError("The label description is damaged.");
      i = e + 1;
    } else if (src[lt + 1] === "/") {
      const e = src.indexOf(">", lt);
      if (e < 0) throw new LbxError("The label description is damaged.");
      const name = src.slice(lt + 2, e).trim();
      const top = stack.pop();
      if (!top || top.name !== name || stack.length === 0)
        throw new LbxError("The label description is damaged (mismatched " + name + ").");
      i = e + 1;
    } else {
      // start tag
      let j = lt + 1;
      while (j < n && !/[\s/>]/.test(src[j])) j++;
      const name = src.slice(lt + 1, j);
      const attrs = {};
      for (;;) {
        while (j < n && /\s/.test(src[j])) j++;
        if (j >= n) throw new LbxError("The label description is cut off.");
        if (src[j] === ">" || (src[j] === "/" && src[j + 1] === ">")) break;
        let k = j;
        while (k < n && !/[\s=/>]/.test(src[k])) k++;
        const an = src.slice(j, k);
        while (k < n && /\s/.test(src[k])) k++;
        if (src[k] !== "=") throw new LbxError("The label description is damaged (attribute " + an + ").");
        k++;
        while (k < n && /\s/.test(src[k])) k++;
        const q = src[k];
        if (q !== '"' && q !== "'")
          throw new LbxError("The label description is damaged (attribute " + an + ").");
        const e = src.indexOf(q, k + 1);
        if (e < 0) throw new LbxError("The label description is cut off.");
        attrs[an] = decodeEntities(src.slice(k + 1, e));
        j = e + 1;
      }
      const node = { name, attrs, children: [], text: "" };
      if (++nodes > 2_000_000) throw new LbxError("The label description is too large.");
      stack[stack.length - 1].children.push(node);
      if (src[j] === "/") {
        i = j + 2;
      } else {
        stack.push(node);
        i = j + 1;
      }
    }
  }
  if (stack.length !== 1) throw new LbxError("The label description is cut off.");
  return root;
}

function child(node, name) {
  return node ? node.children.find((c) => c.name === name) : undefined;
}
function children(node, name) {
  return node ? node.children.filter((c) => c.name === name) : [];
}

// Lengths are written like "12.5pt" (sometimes plain numbers); returns points.
export function pt(v, def = 0) {
  if (v === undefined || v === null || v === "") return def;
  const m = /^\s*(-?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)\s*(pt|mm|in|cm|px)?\s*$/.exec(String(v));
  if (!m) return def;
  const x = parseFloat(m[1]);
  switch (m[2]) {
    case "mm":
      return (x * 72) / 25.4;
    case "cm":
      return (x * 720) / 25.4;
    case "in":
      return x * 72;
    default:
      return x;
  }
}

function color(v, def = "#000000") {
  return /^#[0-9a-fA-F]{6}$/.test(v || "") ? v.toUpperCase() : def;
}

function fontOf(info) {
  const lf = child(info, "text:logFont");
  const fe = child(info, "text:fontExt");
  return {
    family: lf?.attrs.name || "Arial",
    weight: parseInt(lf?.attrs.weight || "400", 10) || 400,
    italic: lf?.attrs.italic === "true",
    size: pt(fe?.attrs.size, 10),
    color: color(fe?.attrs.textColor),
    underline: (fe?.attrs.underline || "0") !== "0",
    strike: (fe?.attrs.strikeout || "0") !== "0",
    effect: fe?.attrs.effect || "NOEFFECT",
  };
}

function boxOf(node) {
  const s = child(node, "pt:objectStyle");
  const a = s?.attrs || {};
  const pen = child(s, "pt:pen")?.attrs || {};
  const brush = child(s, "pt:brush")?.attrs || {};
  return {
    x: pt(a.x),
    y: pt(a.y),
    w: pt(a.width),
    h: pt(a.height),
    angle: parseFloat(a.angle || "0") || 0,
    flip: a.flip || "NONE",
    backColor: color(a.backColor, "#FFFFFF"),
    pen: { style: pen.style || "NULL", width: pt(pen.widthX, 1), color: color(pen.color) },
    brush: { style: brush.style || "NULL", color: color(brush.color) },
    name: child(s, "pt:expanded")?.attrs.objectName || "",
  };
}

// ---------- model ----------
function readText(node, base) {
  const box = base || boxOf(node);
  const data = (child(node, "pt:data")?.text || "").replace(/\r\n?/g, "\n");
  const defFont = fontOf(child(node, "text:ptFontInfo"));
  const runs = [];
  for (const si of children(node, "text:stringItem")) {
    const len = parseInt(si.attrs.charLen || "0", 10) || 0;
    runs.push({ len, font: fontOf(child(si, "text:ptFontInfo")) });
  }
  const ctl = child(node, "text:textControl")?.attrs || {};
  const al = child(node, "text:textAlign")?.attrs || {};
  const st = child(node, "text:textStyle")?.attrs || {};
  // Assign a font to every character (code points). Missing or short runs fall back to the default font.
  const chars = [...data];
  const fonts = new Array(chars.length);
  let k = 0;
  let mismatch = false;
  for (const r of runs) {
    for (let c = 0; c < r.len && k < chars.length; c++) fonts[k++] = r.font;
  }
  if (runs.length && k !== chars.length) mismatch = true;
  for (; k < chars.length; k++) fonts[k] = runs.length ? runs[runs.length - 1].font : defFont;
  return {
    type: "text",
    ...box,
    data,
    chars,
    fonts,
    defFont,
    mismatch,
    control: ctl.control || "FREE",
    shrink: ctl.shrink === "true",
    autoLF: ctl.autoLF === "true",
    hAlign: al.horizontalAlignment || "LEFT",
    vAlign: al.verticalAlignment || "TOP",
    vertical: st.vertical === "true",
    charSpace: parseFloat(st.charSpace || "0") || 0,
    lineSpace: parseFloat(st.lineSpace || "0") || 0,
  };
}

function readObjects(parent, out, issues, depth = 0) {
  if (depth > 20) throw new LbxError("The label is nested too deeply to be read safely.");
  for (const node of parent.children) {
    if (++issues.count > LIMITS.maxObjects) throw new LbxError("The label has too many objects.");
    const nm = node.name;
    if (nm === "text:text") {
      out.push(readText(node));
    } else if (nm === "image:image") {
      const box = boxOf(node);
      const ist = child(node, "image:imageStyle")?.attrs || {};
      const trans = child(child(node, "image:imageStyle"), "image:transparent")?.attrs || {};
      out.push({
        type: "image",
        ...box,
        file: ist.fileName || "",
        transparent: trans.flag === "true" ? color(trans.color, "#FFFFFF") : null,
      });
    } else if (nm === "draw:poly") {
      const box = boxOf(node);
      const ps = child(node, "draw:polyStyle");
      const org = child(ps, "draw:polyOrgPos")?.attrs || {};
      const ptsAttr = child(ps, "draw:polyLinePoints")?.attrs.points || "";
      const dx = box.x - pt(org.x, box.x);
      const dy = box.y - pt(org.y, box.y);
      const pts = ptsAttr
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((p) => p.split(","))
        .filter((a) => a.length === 2)
        .map(([a, b]) => [pt(a) + dx, pt(b) + dy]);
      out.push({ type: "poly", ...box, shape: ps?.attrs.shape || "LINE", points: pts });
    } else if (nm === "draw:rect" || nm === "draw:ellipse") {
      const box = boxOf(node);
      const rs = child(node, "draw:rectStyle")?.attrs || {};
      out.push({
        type: nm === "draw:rect" ? "rect" : "ellipse",
        ...box,
        roundness: pt(rs.roundnessX, 0),
        shape: rs.shape || "RECTANGLE",
      });
    } else if (nm === "draw:frame") {
      const box = boxOf(node);
      const fs = child(node, "draw:frameStyle")?.attrs || {};
      out.push({ type: "frame", ...box, category: fs.category || "", style: fs.style || "" });
    } else if (nm === "table:table") {
      const box = boxOf(node);
      const gp = child(node, "table:gridPosition")?.attrs || {};
      const xs = (gp.x || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((v) => pt(v));
      const ys = (gp.y || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((v) => pt(v));
      const cells = [];
      for (const c of children(child(node, "table:cells"), "table:cell")) {
        const cell = {
          ax: parseInt(c.attrs.addressX || "1", 10),
          ay: parseInt(c.attrs.addressY || "1", 10),
          sx: parseInt(c.attrs.spanX || "1", 10),
          sy: parseInt(c.attrs.spanY || "1", 10),
          back: color(c.attrs.backColor, "#FFFFFF"),
        };
        cells.push(cell);
        const inner = [];
        readObjects(c, inner, issues, depth + 1);
        for (const o of inner) out.push(o);
      }
      out.push({ type: "table", ...box, xs, ys, cells });
    } else if (nm === "barcode:barcode") {
      const box = boxOf(node);
      const bs = child(node, "barcode:barcodeStyle")?.attrs || {};
      out.push({
        type: "barcode",
        ...box,
        protocol: bs.protocol || "",
        data: child(node, "pt:data")?.text || "",
      });
    } else if (nm === "pt:group" || nm === "pt:objects" || nm === "pt:group:objects") {
      readObjects(node, out, issues, depth + 1);
    } else if (nm !== "pt:objectStyle" && child(node, "pt:objectStyle")) {
      // Unknown object type (any namespace): keep its box so it can be reported as not drawn.
      out.push({ type: "unknown", tag: nm, ...boxOf(node) });
    } else if (/^(text|image|draw|barcode|table|database|pt):/.test(nm) && nm !== "pt:objectStyle") {
      readObjects(node, out, issues, depth + 1);
    }
  }
}

export function readLabelXml(xmlText) {
  const doc = parseXml(xmlText);
  const d = child(doc, "pt:document");
  if (!d) throw new LbxError("This file does not contain a P-touch label (label.xml has no pt:document).");
  const body = child(d, "pt:body");
  const sheets = children(body, "style:sheet");
  if (!sheets.length) throw new LbxError("The label has no sheet.");
  const result = [];
  const issues = { count: 0 };
  if (sheets.length > 200) throw new LbxError("The label has too many sheets.");
  for (const sh of sheets) {
    const pa = child(sh, "style:paper")?.attrs || {};
    const objects = [];
    readObjects(child(sh, "pt:objects") || { children: [] }, objects, issues);
    const tape = pt(pa.width);
    const len = pt(pa.height);
    const landscape = (pa.orientation || "portrait") === "landscape";
    const sheet = {
      name: sh.attrs.name || "",
      tapeWidth: tape,
      length: len,
      landscape,
      autoLength: pa.autoLength === "true",
      margins: { l: pt(pa.marginLeft), t: pt(pa.marginTop), r: pt(pa.marginRight), b: pt(pa.marginBottom) },
      printer: pa.printerName || "",
      paperColor: color(pa.paperColor, "#FFFFFF"),
      objects,
    };
    // Page size in label coordinates (x runs along the tape in landscape).
    sheet.width = landscape ? len : tape;
    sheet.height = landscape ? tape : len;
    if (sheet.autoLength) {
      // The stored length is a maximum; the printed label ends after the last object plus the end margin.
      let maxX = 0;
      for (const o of objects) {
        if (o.type === "table") continue;
        const right = landscape ? o.x + o.w : o.y + o.h;
        if (right > maxX) maxX = right;
      }
      const endMargin = landscape ? sheet.margins.t : sheet.margins.b;
      const auto = Math.min(len, maxX + endMargin);
      if (auto > 0) {
        if (landscape) sheet.width = auto;
        else sheet.height = auto;
      }
    }
    result.push(sheet);
  }
  return result;
}

// Reads a whole .lbx (bytes) into { sheets, images: Map(name -> {bytes, kind}), props, notes }.
export async function readLbx(bytes) {
  if (bytes.length > LIMITS.maxFileBytes) throw new LbxError("The file is too large (limit 60 MB).");
  const zip = listZip(bytes);
  const labelName = zip.names.find((n) => n.toLowerCase() === "label.xml");
  if (!labelName)
    throw new LbxError("This ZIP file does not contain label.xml, so it is not a P-touch .lbx label.");
  const xml = new TextDecoder("utf-8").decode(await zip.read(labelName));
  const sheets = readLabelXml(xml);
  let title = "";
  const propName = zip.names.find((n) => n.toLowerCase() === "prop.xml");
  if (propName) {
    try {
      const p = parseXml(new TextDecoder("utf-8").decode(await zip.read(propName)));
      const props = child(p, "meta:properties");
      title = (child(props, "dc:title")?.text || "").trim();
    } catch {
      /* properties are optional */
    }
  }
  const wanted = new Set();
  for (const s of sheets) for (const o of s.objects) if (o.type === "image" && o.file) wanted.add(o.file);
  const images = new Map();
  const byEntry = new Map();
  let imageBytes = 0;
  for (const name of wanted) {
    const real =
      zip.names.find((n) => n === name) || zip.names.find((n) => n.toLowerCase() === name.toLowerCase());
    if (!real) continue;
    let img = byEntry.get(real);
    if (!img) {
      const b = await zip.read(real);
      imageBytes += b.length;
      if (imageBytes > LIMITS.maxTotalBytes)
        throw new LbxError("The pictures in this file are too large in total.");
      img = { bytes: b, kind: imageKind(b), entry: real };
      byEntry.set(real, img);
    }
    images.set(name, img);
  }
  return { sheets, images, title };
}

export function imageKind(b) {
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "bmp";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (
    b.length >= 4 &&
    ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 42))
  )
    return "tiff";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif";
  return "unknown";
}

// ---------- text layout ----------
function sameFont(a, b) {
  return (
    a === b ||
    (a.family === b.family &&
      a.weight === b.weight &&
      a.italic === b.italic &&
      a.size === b.size &&
      a.color === b.color &&
      a.underline === b.underline &&
      a.strike === b.strike)
  );
}

// measure(text, font) -> width in points for a font {family, weight, italic, size}.
// Returns { lines: [{ y, items: [{x, text, font}] }], scale }.
export function layoutText(t, measure) {
  // Split characters into lines (explicit newlines; optional wrapping when autoLF and the box is fixed).
  const lines = [[]];
  for (let i = 0; i < t.chars.length; i++) {
    const ch = t.chars[i];
    if (ch === "\n") lines.push([]);
    else lines[lines.length - 1].push({ ch, font: t.fonts[i] });
  }
  const fixed = t.control !== "FREE";
  // Automatic line breaks inside a fixed box (when the text is not shrunk to fit instead):
  // break at spaces, or inside a word that is wider than the box on its own.
  if (fixed && t.autoLF && !t.shrink && t.w > 0) {
    const wrapped = [];
    const width = (cs) => {
      let w = 0;
      for (const c of cs) w += measure(c.ch, c.font);
      return w;
    };
    for (const ln of lines) {
      let cur = [];
      let lastSpace = -1;
      for (const c of ln) {
        cur.push(c);
        if (c.ch === " ") lastSpace = cur.length - 1;
        if (cur.length > 1 && width(cur) > t.w + 1e-6) {
          if (lastSpace > 0) {
            wrapped.push(cur.slice(0, lastSpace));
            cur = cur.slice(lastSpace + 1);
          } else {
            wrapped.push(cur.slice(0, -1));
            cur = [c];
          }
          lastSpace = cur.findIndex((x) => x.ch === " ");
        }
      }
      wrapped.push(cur);
    }
    lines.length = 0;
    for (const w of wrapped) lines.push(w); // no spread: very long text has many lines
  }
  const lineGap = 1 + (t.lineSpace || 0) / 100;
  const doLayout = (scale) => {
    const out = [];
    let maxW = 0;
    let totalH = 0;
    for (const ln of lines) {
      // group consecutive characters with the same font
      const items = [];
      for (const c of ln) {
        const last = items[items.length - 1];
        if (last && sameFont(last.font, c.font)) last.text += c.ch;
        else items.push({ text: c.ch, font: c.font });
      }
      let w = 0;
      let size = 0;
      for (const it of items) {
        const f = { ...it.font, size: it.font.size * scale };
        it.font = f;
        it.w = measure(it.text, f) + (t.charSpace ? (t.charSpace / 100) * f.size * [...it.text].length : 0);
        w += it.w;
        size = Math.max(size, f.size);
      }
      if (!items.length) size = t.defFont.size * scale;
      const lh = size * 1.15 * Math.max(0.3, lineGap);
      out.push({ items, w, size, lh });
      maxW = Math.max(maxW, w);
      totalH += lh;
    }
    return { out, maxW, totalH };
  };
  let scale = 1;
  let L = doLayout(1);
  if (fixed && t.shrink && t.w > 0 && t.h > 0 && (L.maxW > t.w || L.totalH > t.h)) {
    scale = Math.min(t.w / Math.max(L.maxW, 1e-6), t.h / Math.max(L.totalH, 1e-6));
    scale = Math.max(0.05, Math.min(1, scale));
    L = doLayout(scale);
  }
  // vertical placement
  let y0;
  if (t.vAlign === "CENTER") y0 = t.y + (t.h - L.totalH) / 2;
  else if (t.vAlign === "BOTTOM") y0 = t.y + t.h - L.totalH;
  else y0 = t.y;
  const res = [];
  let y = y0;
  for (const ln of L.out) {
    let x;
    if (t.hAlign === "CENTER") x = t.x + (t.w - ln.w) / 2;
    else if (t.hAlign === "RIGHT") x = t.x + t.w - ln.w;
    else x = t.x;
    const baseline = y + ln.size * 0.92;
    const items = [];
    let cx = x;
    for (const it of ln.items) {
      items.push({ x: cx, y: baseline, text: it.text, font: it.font, w: it.w });
      cx += it.w;
    }
    res.push({ y: baseline, items, w: ln.w });
    y += ln.lh;
  }
  return { lines: res, scale, width: L.maxW, height: L.totalH, top: y0 };
}

// Approximate measurer for tests / when no canvas is available.
export function approxMeasure(text, font) {
  let w = 0;
  for (const ch of text)
    w += /[iljt.,:;'|!]/.test(ch) ? 0.3 : /[MW@]/.test(ch) ? 0.85 : /[A-Z0-9]/.test(ch) ? 0.65 : 0.55;
  return w * font.size * (font.weight >= 600 ? 1.06 : 1);
}

export function cssFontFamily(name) {
  const n = (name || "").replace(/["\\]/g, "");
  const known = {
    arial: "Arial, Helvetica, sans-serif",
    "arial narrow": "'Arial Narrow', Arial, sans-serif",
    helvetica: "Helvetica, Arial, sans-serif",
    "times new roman": "'Times New Roman', Times, serif",
    "courier new": "'Courier New', Courier, monospace",
  };
  return known[n.toLowerCase()] || `'${n}', Arial, sans-serif`;
}

// ---------- output ----------
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}
function n(v) {
  return Number.isFinite(v) ? +v.toFixed(3) : 0;
}

// Collects what cannot be drawn faithfully so the page can say so.
export function sheetNotes(sheet, images) {
  const notes = [];
  const count = (t) => sheet.objects.filter((o) => o.type === t).length;
  if (count("frame"))
    notes.push(
      `${count("frame")} decorative frame(s) from P-touch Editor's built-in frame library are drawn as a plain outline.`,
    );
  if (count("barcode"))
    notes.push(`${count("barcode")} barcode(s) are not drawn (shown as a dashed box in the preview only).`);
  if (count("unknown")) notes.push(`${count("unknown")} object(s) of an unsupported type are not drawn.`);
  const missing = sheet.objects.filter((o) => o.type === "image" && !images.has(o.file)).length;
  if (missing) notes.push(`${missing} image(s) are missing from the file and are not drawn.`);
  if (sheet.objects.some((o) => o.type === "text" && o.vertical))
    notes.push("Vertical text is drawn horizontally.");
  if (sheet.objects.some((o) => o.type === "text" && o.mismatch))
    notes.push(
      "Some text formatting could not be matched to the characters; fallback formatting was used.",
    );
  const trans = sheet.objects.filter((o) => o.type === "image" && o.transparent).length;
  if (trans) notes.push(`The transparent-colour setting of ${trans} image(s) is not applied.`);
  if (
    sheet.objects.some((o) => o.type === "text" && o.fonts.some((f) => f.effect && f.effect !== "NOEFFECT"))
  )
    notes.push("Text effects (such as shadow or outline) are not drawn.");
  if (sheet.objects.some((o) => o.angle && o.type !== "table"))
    notes.push("Rotated objects are drawn rotated around their centre; check their position.");
  return notes;
}

// SVG of one sheet. imageHref(name) -> data URL or null. Coordinates in points.
export function sheetToSvg(sheet, measure, imageHref, { preview = false } = {}) {
  const W = n(sheet.width);
  const H = n(sheet.height);
  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}pt" height="${H}pt" viewBox="0 0 ${W} ${H}">`,
    `<rect x="0" y="0" width="${W}" height="${H}" fill="${sheet.paperColor}"/>`,
  );
  const defs = new Map();
  const defParts = [];
  const rot = (o) => {
    const flip =
      o.flip === "HORIZONTAL"
        ? [-1, 1]
        : o.flip === "VERTICAL"
          ? [1, -1]
          : o.flip === "BOTH"
            ? [-1, -1]
            : null;
    if (!o.angle && !flip) return "";
    const cx = n(o.x + o.w / 2);
    const cy = n(o.y + o.h / 2);
    let t = "";
    if (o.angle) t += `rotate(${n(-o.angle)} ${cx} ${cy})`;
    if (flip) t += ` translate(${cx} ${cy}) scale(${flip[0]} ${flip[1]}) translate(${-cx} ${-cy})`;
    return ` transform="${t.trim()}"`;
  };
  const stroke = (o) =>
    o.pen.style === "NULL" ? 'stroke="none"' : `stroke="${o.pen.color}" stroke-width="${n(o.pen.width)}"`;
  const fill = (o) => (o.brush.style === "NULL" ? 'fill="none"' : `fill="${o.brush.color}"`);
  for (const o of sheet.objects) {
    if (o.type === "text") {
      const L = layoutText(o, measure);
      const g = [];
      for (const ln of L.lines)
        for (const it of ln.items) {
          const f = it.font;
          const deco = [f.underline ? "underline" : "", f.strike ? "line-through" : ""]
            .filter(Boolean)
            .join(" ");
          g.push(
            `<text x="${n(it.x)}" y="${n(it.y)}" font-family="${esc(cssFontFamily(f.family))}" font-size="${n(f.size)}" font-weight="${f.weight}"${f.italic ? ' font-style="italic"' : ""}${deco ? ` text-decoration="${deco}"` : ""} fill="${f.color}" textLength="${n(it.w)}" lengthAdjust="spacingAndGlyphs" xml:space="preserve">${esc(it.text)}</text>`,
          );
        }
      parts.push(`<g${rot(o)}>${g.join("")}</g>`);
    } else if (o.type === "image") {
      const href = imageHref(o.file);
      if (href) {
        // each picture is embedded once and reused, however often the label shows it
        let id = defs.get(href);
        if (!id) {
          id = "p" + defs.size;
          defs.set(href, id);
          defParts.push(
            `<symbol id="${id}" viewBox="0 0 1 1" preserveAspectRatio="none"><image x="0" y="0" width="1" height="1" preserveAspectRatio="none" href="${esc(href)}"/></symbol>`,
          );
        }
        parts.push(
          `<use href="#${id}" x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}"${rot(o)}/>`,
        );
      }
    } else if (o.type === "poly") {
      if (o.points.length >= 2) {
        const pts = o.points.map(([a, b]) => `${n(a)},${n(b)}`).join(" ");
        const tag = o.shape === "POLYGON" ? "polygon" : "polyline";
        const s = o.pen.style === "NULL" ? `stroke="#000000" stroke-width="${n(o.pen.width)}"` : stroke(o);
        parts.push(`<${tag} points="${pts}" ${s} ${tag === "polygon" ? fill(o) : 'fill="none"'}${rot(o)}/>`);
      }
    } else if (o.type === "rect") {
      const r = o.shape === "ROUNDRECTANGLE" ? ` rx="${n(o.roundness)}"` : "";
      parts.push(
        `<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}"${r} ${stroke(o)} ${fill(o)}${rot(o)}/>`,
      );
    } else if (o.type === "ellipse") {
      parts.push(
        `<ellipse cx="${n(o.x + o.w / 2)}" cy="${n(o.y + o.h / 2)}" rx="${n(o.w / 2)}" ry="${n(o.h / 2)}" ${stroke(o)} ${fill(o)}${rot(o)}/>`,
      );
    } else if (o.type === "frame") {
      parts.push(
        `<rect x="${n(o.x + 0.5)}" y="${n(o.y + 0.5)}" width="${n(Math.max(0, o.w - 1))}" height="${n(Math.max(0, o.h - 1))}" rx="3" stroke="#000000" stroke-width="1" fill="none"${rot(o)}/>`,
      );
    } else if (o.type === "table") {
      const segs = [];
      const x0 = o.x;
      const y0 = o.y;
      const xs = o.xs.length ? o.xs : [0, o.w];
      const ys = o.ys.length ? o.ys : [0, o.h];
      for (const gx of xs) segs.push(`M${n(x0 + gx)} ${n(y0 + ys[0])}V${n(y0 + ys[ys.length - 1])}`);
      for (const gy of ys) segs.push(`M${n(x0 + xs[0])} ${n(y0 + gy)}H${n(x0 + xs[xs.length - 1])}`);
      parts.push(`<path d="${segs.join("")}" stroke="#000000" stroke-width="0.5" fill="none"/>`);
    } else if ((o.type === "barcode" || o.type === "unknown") && preview) {
      parts.push(
        `<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" stroke="#C00000" stroke-dasharray="3 2" stroke-width="0.8" fill="none"/>`,
      );
    }
  }
  if (defParts.length) parts.splice(2, 0, "<defs>" + defParts.join("") + "</defs>");
  parts.push("</svg>");
  return parts.join("");
}

// All text of a file, one row per text object (for CSV export).
export function textRows(sheets) {
  const rows = [];
  sheets.forEach((s, si) => {
    for (const o of s.objects)
      if (o.type === "text" && o.data.trim()) rows.push({ sheet: si + 1, x: o.x, y: o.y, text: o.data });
  });
  rows.sort((a, b) => a.sheet - b.sheet || a.x - b.x || a.y - b.y);
  return rows;
}

export function csvCell(v) {
  let s = String(v);
  // spreadsheet formula injection: also full-width signs, control characters and leading spaces
  if (/^[\s\u00a0\u3000]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r\n]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---------- splitting a strip into separate labels ----------
// Many label files hold several small labels in one long strip (for example part-label sets).
// Objects are grouped along the length of the tape; a cut is placed in the middle of every
// empty gap of at least `minGap` points. Returns sheets of the same tape width, one per group.
export function splitSheet(sheet, { minGap = 2, pad = null, measure = null } = {}) {
  const along = sheet.landscape;
  // Groups are formed from the stored object boxes (P-touch's own layout); the drawn extent
  // (text as laid out here, rotation applied) is then checked so that nothing is cut.
  const ext = sheet.objects.map((o) => {
    const e = drawnExtent({ ...o, type: o.type === "text" ? "box" : o.type }, null);
    return along ? [e[0], e[2]] : [e[1], e[3]];
  });
  const drawn = sheet.objects.map((o) => {
    const e = drawnExtent(o, measure);
    return along ? [e[0], e[2]] : [e[1], e[3]];
  });
  const spans = ext
    .filter(([a, b]) => b >= a)
    .slice()
    .sort((p, q) => p[0] - q[0]);
  if (!spans.length) return [sheet];
  const groups = [];
  let [s0, e0] = spans[0];
  for (const [a, b] of spans.slice(1)) {
    if (a - e0 >= minGap) {
      groups.push([s0, e0]);
      s0 = a;
      e0 = b;
    } else e0 = Math.max(e0, b);
  }
  groups.push([s0, e0]);
  // In strips where labels carry pictures (part-label sets), a group without any picture is a
  // detail of its neighbour (a table or a second text block), so it joins the closer neighbour.
  const hasImage = (g) =>
    sheet.objects.some((o, k) => {
      if (o.type !== "image") return false;
      const c = (ext[k][0] + ext[k][1]) / 2;
      return c >= g[0] && c <= g[1];
    });
  if (groups.some(hasImage) && groups.length > 1) {
    for (let i = 0; i < groups.length; i++) {
      if (groups.length < 2 || hasImage(groups[i])) continue;
      const gl = i > 0 ? groups[i][0] - groups[i - 1][1] : Infinity;
      const gr = i < groups.length - 1 ? groups[i + 1][0] - groups[i][1] : Infinity;
      const j = gl <= gr ? i - 1 : i + 1;
      groups[j] = [Math.min(groups[j][0], groups[i][0]), Math.max(groups[j][1], groups[i][1])];
      groups.splice(i, 1);
      i = -1;
    }
  }
  if (groups.length < 2) return [sheet];
  const total = along ? sheet.width : sheet.height;
  const cuts = [Math.min(0, groups[0][0])];
  for (let i = 0; i < groups.length - 1; i++) cuts.push((groups[i][1] + groups[i + 1][0]) / 2);
  cuts.push(Math.max(total, groups[groups.length - 1][1]));
  const out = [];
  const used = new Array(sheet.objects.length).fill(false);
  for (let i = 0; i < groups.length; i++) {
    let a = cuts[i];
    let b = cuts[i + 1];
    if (pad !== null) {
      a = Math.max(a, groups[i][0] - pad);
      b = Math.min(b, groups[i][1] + pad);
    }
    const objs = [];
    sheet.objects.forEach((o, k) => {
      // every object goes to the part that contains its whole drawn extent
      if (!used[k] && drawn[k][0] >= cuts[i] - 1e-6 && drawn[k][1] <= cuts[i + 1] + 1e-6) {
        used[k] = true;
        objs.push(shift(o, along ? -a : 0, along ? 0 : -a));
      }
    });
    out.push({
      ...sheet,
      objects: objs,
      width: along ? b - a : sheet.width,
      height: along ? sheet.height : b - a,
      part: i + 1,
    });
  }
  // If any object would be cut or left out, do not split at all.
  if (used.some((u) => !u)) return [sheet];
  return out;
}

function shift(o, dx, dy) {
  const r = { ...o, x: o.x + dx, y: o.y + dy };
  if (o.points) r.points = o.points.map(([a, b]) => [a + dx, b + dy]);
  return r;
}

// Drawn extent of an object [x0, y0, x1, y1] in label coordinates (text as laid out, rotation applied).
export function drawnExtent(o, measure) {
  let x0 = o.x,
    y0 = o.y,
    x1 = o.x + o.w,
    y1 = o.y + o.h;
  if (o.type === "text" && measure) {
    const L = layoutText(o, measure);
    for (const ln of L.lines) {
      if (!ln.items.length) continue;
      x0 = Math.min(x0, ln.items[0].x);
      x1 = Math.max(x1, ln.items[0].x + ln.w);
    }
    y0 = Math.min(y0, L.top);
    y1 = Math.max(y1, L.top + L.height);
  } else if (o.type === "poly" && o.points.length) {
    const hw = (o.pen?.width || 1) / 2;
    // a loop, not Math.min(...points): a spread of a very long polyline overflows the call stack
    x0 = y0 = Infinity;
    x1 = y1 = -Infinity;
    for (const [px, py] of o.points) {
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
    }
    x0 -= hw;
    x1 += hw;
    y0 -= hw;
    y1 += hw;
  }
  // stroke width reaches half outside the outline
  const sw =
    o.type === "frame"
      ? 1
      : o.type === "table"
        ? 0.5
        : (o.type === "rect" || o.type === "ellipse") && o.pen && o.pen.style !== "NULL"
          ? o.pen.width
          : 0;
  if (o.type !== "poly" && sw) {
    x0 -= sw / 2;
    y0 -= sw / 2;
    x1 += sw / 2;
    y1 += sw / 2;
  }
  // flips mirror the drawing around the centre of the object box
  if (o.flip === "HORIZONTAL" || o.flip === "BOTH") {
    const cx = o.x + o.w / 2;
    [x0, x1] = [2 * cx - x1, 2 * cx - x0];
  }
  if (o.flip === "VERTICAL" || o.flip === "BOTH") {
    const cy = o.y + o.h / 2;
    [y0, y1] = [2 * cy - y1, 2 * cy - y0];
  }
  if (o.angle) {
    const cx = o.x + o.w / 2,
      cy = o.y + o.h / 2;
    const r = (-o.angle * Math.PI) / 180;
    const c = Math.cos(r),
      sn = Math.sin(r);
    const pts = [
      [x0, y0],
      [x1, y0],
      [x0, y1],
      [x1, y1],
    ].map(([x, y]) => [cx + (x - cx) * c - (y - cy) * sn, cy + (x - cx) * sn + (y - cy) * c]);
    x0 = Math.min(...pts.map((p) => p[0]));
    x1 = Math.max(...pts.map((p) => p[0]));
    y0 = Math.min(...pts.map((p) => p[1]));
    y1 = Math.max(...pts.map((p) => p[1]));
  }
  return [x0, y0, x1, y1];
}

// True if some text, as laid out with `measure`, runs outside its own fixed text box or outside
// the label (both directions; rotation is taken into account for the label check).
export function textOverflows(sheet, measure, tol = 0.75) {
  for (const o of sheet.objects) {
    if (o.type !== "text" || !o.data.trim()) continue;
    const [x0, y0, x1, y1] = drawnExtent(o, measure);
    if (x0 < -tol || y0 < -tol || x1 > sheet.width + tol || y1 > sheet.height + tol) return true;
    if (o.control !== "FREE" && o.w > 0 && o.h > 0) {
      const L = layoutText(o, measure);
      if (L.height > o.h + tol) return true;
      for (const ln of L.lines) {
        if (!ln.items.length) continue;
        const left = ln.items[0].x;
        if (left < o.x - tol || left + ln.w > o.x + o.w + tol) return true;
      }
    }
  }
  return false;
}
