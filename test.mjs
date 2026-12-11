// node test.mjs            -> synthetic tests (no external files)
// SAMPLES=/dir node test.mjs -> also reads every .lbx under /dir
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import * as core from "./core.js";
import { decodeTiff } from "./tiff.js";

let n = 0;
const ok = (c, msg) => {
  if (!c) throw new Error("FAIL: " + msg);
  n++;
};
const rejects = async (p, re, msg) => {
  try {
    await p;
  } catch (e) {
    ok(re.test(e.message), msg + " (got: " + e.message + ")");
    return;
  }
  throw new Error("FAIL (no error): " + msg);
};

// --- tiny ZIP writer (stored or deflated) ---
function crc32(b) {
  let c,
    crc = 0xffffffff;
  for (let i = 0; i < b.length; i++) {
    c = (crc ^ b[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(files, { deflate = true, encrypt = false } = {}) {
  const locals = [];
  const central = [];
  let off = 0;
  for (const [name, data0] of Object.entries(files)) {
    const data = typeof data0 === "string" ? Buffer.from(data0, "utf8") : Buffer.from(data0);
    const comp = deflate ? zlib.deflateRawSync(data) : data;
    const nm = Buffer.from(name, "utf8");
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE((encrypt ? 1 : 0) | 0x800, 6);
    h.writeUInt16LE(deflate ? 8 : 0, 8);
    h.writeUInt32LE(crc32(data), 14);
    h.writeUInt32LE(comp.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(nm.length, 26);
    locals.push(h, nm, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE((encrypt ? 1 : 0) | 0x800, 8);
    c.writeUInt16LE(deflate ? 8 : 0, 10);
    c.writeUInt32LE(crc32(data), 16);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nm.length, 28);
    c.writeUInt32LE(off, 42);
    central.push(c, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(Object.keys(files).length, 8);
  e.writeUInt16LE(Object.keys(files).length, 10);
  e.writeUInt32LE(cd.length, 12);
  e.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, e]));
}

const NS =
  'xmlns:pt="http://schemas.brother.info/ptouch/2007/lbx/main" xmlns:style="s" xmlns:text="t" xmlns:draw="d" xmlns:image="i" xmlns:barcode="b" xmlns:table="tb"';
const os = (x, y, w, h, extra = "") =>
  `<pt:objectStyle x="${x}pt" y="${y}pt" width="${w}pt" height="${h}pt" backColor="#FFFFFF" angle="0" anchor="TOPLEFT" flip="NONE"${extra}><pt:pen style="NULL" widthX="1pt" widthY="1pt" color="#000000"/><pt:brush style="NULL" color="#000000" id="0"/><pt:expanded objectName="o"/></pt:objectStyle>`;
const font = (size, weight = 400) =>
  `<text:ptFontInfo><text:logFont name="Arial" width="0" italic="false" weight="${weight}"/><text:fontExt effect="NOEFFECT" underline="0" strikeout="0" size="${size}pt" textColor="#000000"/></text:ptFontInfo>`;
const text = (x, y, w, h, data, runs, ctl = "FREE", shrink = "false", ha = "LEFT", va = "TOP") =>
  `<text:text>${os(x, y, w, h)}${font(10)}<text:textControl control="${ctl}" shrink="${shrink}" autoLF="false"/><text:textAlign horizontalAlignment="${ha}" verticalAlignment="${va}"/><text:textStyle vertical="false" charSpace="0" lineSpace="0"/><pt:data>${data}</pt:data>${runs
    .map(([len, size, wt]) => `<text:stringItem charLen="${len}">${font(size, wt)}</text:stringItem>`)
    .join("")}</text:text>`;
const doc = (objects, paper = 'width="33.6pt" height="300pt" orientation="landscape" autoLength="false"') =>
  `<?xml version="1.0" encoding="UTF-8"?><pt:document ${NS}><pt:body><style:sheet name="Sheet 1"><style:paper media="0" ${paper} marginLeft="4pt" marginTop="5.6pt" marginRight="4pt" marginBottom="5.6pt" paperColor="#FFFFFF" printerName="Brother PT-TEST"/><pt:objects>${objects}</pt:objects></style:sheet></pt:body></pt:document>`;

// 2x2 24-bit BMP
function bmp() {
  const w = 2,
    h = 2,
    row = 8,
    size = 54 + row * h;
  const b = Buffer.alloc(size);
  b.write("BM", 0);
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  return b;
}

// ---------- 1. pt() and XML ----------
ok(
  core.pt("12.5pt") === 12.5 &&
    core.pt("10") === 10 &&
    Math.abs(core.pt("25.4mm") - 72) < 1e-9 &&
    core.pt("x", 7) === 7,
  "pt units",
);
{
  const r = core.parseXml(
    '<?xml version="1.0"?><!-- c --><a k="1 &amp; 2"><b/>x&lt;y&#65;&#x42;<![CDATA[<raw>]]></a>',
  );
  const a = r.children[0];
  ok(a.attrs.k === "1 & 2" && a.children[0].name === "b" && a.text === "x<yAB<raw>", "xml parse");
  for (const bad of ["<a><b></a>", "<a", '<a k="1></a>', "<a k=1></a>"]) {
    let threw = false;
    try {
      core.parseXml(bad);
    } catch (e) {
      threw = e instanceof core.LbxError;
    }
    ok(threw, "xml rejects " + bad);
  }
}

// ---------- 2. full synthetic file ----------
const objects =
  text(10, 5, 20, 20, "1×1\n3005", [
    [3, 10, 700],
    [1, 10, 400],
    [4, 8, 400],
  ]) +
  `<image:image>${os(40, 2, 20, 20)}<image:imageStyle fileName="Object1.bmp"><image:transparent flag="false" color="#FFFFFF"></image:transparent></image:imageStyle></image:image>` +
  `<draw:poly>${os(100, 0, 1, 30)}<draw:polyStyle shape="LINE"><draw:polyOrgPos x="50pt" y="0pt" width="1pt" height="30pt"/><draw:polyLinePoints points="50pt,0pt 50pt,30pt"/></draw:polyStyle></draw:poly>` +
  `<draw:frame>${os(120, 2, 40, 28)}<draw:frameStyle category="SPECIAL2" style="10"/></draw:frame>` +
  `<barcode:barcode>${os(170, 2, 40, 28)}<barcode:barcodeStyle protocol="CODE39"/><pt:data>ABC</pt:data></barcode:barcode>` +
  `<draw:rect>${os(300, 2, 10, 10)}<draw:rectStyle shape="ROUNDRECTANGLE" roundnessX="2pt"/></draw:rect><draw:ellipse>${os(320, 2, 10, 6)}</draw:ellipse>` +
  `<draw:mystery>${os(220, 2, 10, 10)}</draw:mystery>` +
  `<table:table>${os(240, 2, 40, 20)}<table:tableStyle row="2" column="2"/><table:gridPosition x="0pt 20pt 40pt" y="0pt 10pt 20pt"/><table:cells><table:cell addressX="1" addressY="1" spanX="1" spanY="1" backColor="#FFFFFF">${text(241, 3, 18, 8, "7L", [[2, 6, 700]], "FIXEDFRAME", "true", "RIGHT", "CENTER")}</table:cell></table:cells></table:table>`;
const file = zip({
  "label.xml": doc(objects),
  "prop.xml": '<?xml version="1.0"?><meta:properties><dc:title>Test &amp; title</dc:title></meta:properties>',
  "Object1.bmp": bmp(),
});
const res = await core.readLbx(file);
ok(res.title === "Test & title", "title from prop.xml");
ok(res.sheets.length === 1, "one sheet");
const s = res.sheets[0];
ok(
  s.landscape && s.width === 300 && Math.abs(s.height - 33.6) < 1e-9 && s.printer === "Brother PT-TEST",
  "sheet geometry",
);
const types = s.objects
  .map((o) => o.type)
  .sort()
  .join(",");
ok(types === "barcode,ellipse,frame,image,poly,rect,table,text,text,unknown", "object types: " + types);
const t0 = s.objects.find((o) => o.type === "text" && o.data.startsWith("1"));
ok(
  t0.chars.length === 8 &&
    !t0.mismatch &&
    t0.fonts[0].weight === 700 &&
    t0.fonts[3].weight === 400 &&
    t0.fonts[4].size === 8,
  "text runs map to characters",
);
const poly = s.objects.find((o) => o.type === "poly");
ok(poly.points[0][0] === 100 && poly.points[1][1] === 30, "poly points shifted by objectStyle - orgPos");
ok(res.images.get("Object1.bmp").kind === "bmp", "image found and typed");
const notes = core.sheetNotes(s, res.images).join(" | ");
ok(
  /1 decorative frame/.test(notes) &&
    /1 barcode/.test(notes) &&
    /1 object\(s\) of an unsupported/.test(notes),
  "notes list frame/barcode/unknown: " + notes,
);
ok(!/missing/.test(notes), "no missing-image note");
const svg = core.sheetToSvg(s, core.approxMeasure, (nm) =>
  nm === "Object1.bmp" ? "data:image/png;base64,AAAA" : null,
);
ok(
  svg.startsWith("<svg") && svg.endsWith("</svg>") && (svg.match(/<text /g) || []).length === 3,
  "svg text items",
);
ok(
  svg.includes('href="data:image/png;base64,AAAA"') &&
    svg.includes("<polyline") &&
    svg.includes('<path d="M'),
  "svg image/poly/table",
);
ok(
  svg.includes('<rect x="300" y="2" width="10" height="10" rx="2"') &&
    svg.includes('<ellipse cx="325" cy="5" rx="5" ry="3"'),
  "svg rect/ellipse",
);
ok(!svg.includes("stroke-dasharray"), "export svg has no preview-only boxes");
ok(
  core.sheetToSvg(s, core.approxMeasure, () => null, { preview: true }).includes("stroke-dasharray"),
  "preview marks barcode",
);
ok(core.parseXml(svg).children[0].name === "svg", "svg is well-formed XML");

// missing image note
{
  const f2 = zip({
    "label.xml": doc(`<image:image>${os(1, 1, 5, 5)}<image:imageStyle fileName="Nope.bmp"/></image:image>`),
  });
  const r2 = await core.readLbx(f2);
  ok(
    /1 image\(s\) are missing/.test(core.sheetNotes(r2.sheets[0], r2.images).join(" ")),
    "missing image note",
  );
}

// ---------- 3. layout ----------
{
  const L = core.layoutText(t0, core.approxMeasure);
  ok(L.lines.length === 2 && L.scale === 1, "two lines, no shrink for FREE");
  ok(
    L.lines[0].items.length === 1 &&
      L.lines[0].items[0].text === "1×1" &&
      L.lines[0].items[0].font.weight === 700,
    "bold run grouped",
  );
  ok(L.lines[1].items[0].text === "3005" && L.lines[1].items[0].font.size === 8, "second line run");
  ok(L.lines[1].y > L.lines[0].y, "line order");
  const cell = s.objects.find((o) => o.type === "text" && o.data === "7L");
  const big = { ...cell, fonts: cell.fonts.map((f) => ({ ...f, size: 40 })) };
  const L2 = core.layoutText(big, core.approxMeasure);
  ok(L2.scale < 1 && L2.width <= cell.w + 1e-6 && L2.height <= cell.h + 1e-6, "shrink fits FIXEDFRAME box");
  const right = L2.lines[0].items[0].x + L2.lines[0].w;
  ok(Math.abs(right - (cell.x + cell.w)) < 1e-6, "right alignment");
  const noShrink = core.layoutText({ ...big, shrink: false }, core.approxMeasure);
  ok(noShrink.scale === 1, "no shrink when shrink=false");
}

// overflow detection
{
  const tf = (data, ctl, w) => ({
    type: "text",
    x: 2,
    y: 2,
    w,
    h: 20,
    data,
    chars: [...data],
    fonts: [...data].map(() => ({ family: "Arial", weight: 400, italic: false, size: 10, color: "#000000" })),
    defFont: { size: 10 },
    control: ctl,
    shrink: false,
    hAlign: "LEFT",
    vAlign: "TOP",
    lineSpace: 0,
    charSpace: 0,
  });
  const sh = (o) => ({ width: 100, height: 30, objects: [o] });
  ok(!core.textOverflows(sh(tf("abc", "FIXEDFRAME", 40)), core.approxMeasure), "short text fits");
  ok(
    core.textOverflows(sh(tf("abcdefghijklmnop", "FIXEDFRAME", 20)), core.approxMeasure),
    "fixed box overflow detected",
  );
  ok(!core.textOverflows(sh(tf("abcdefghij", "FREE", 5)), core.approxMeasure), "free box may grow");
  ok(
    core.textOverflows(sh(tf("abcdefghijklmnopqrstuvwxyzabcdefghijkl", "FREE", 5)), core.approxMeasure),
    "label boundary overflow detected",
  );
}

// mismatched runs fall back without crashing
{
  const f3 = zip({ "label.xml": doc(text(1, 1, 50, 20, "abcdef", [[2, 10, 400]])) });
  const r3 = await core.readLbx(f3);
  ok(r3.sheets[0].objects[0].mismatch === true, "run/char mismatch flagged");
  ok(/could not be matched/.test(core.sheetNotes(r3.sheets[0], r3.images).join(" ")), "mismatch note");
}

// auto length
{
  const f4 = zip({
    "label.xml": doc(
      text(10, 1, 50, 20, "x", [[1, 10, 400]]),
      'width="33.6pt" height="850pt" orientation="landscape" autoLength="true"',
    ),
  });
  const r4 = await core.readLbx(f4);
  ok(Math.abs(r4.sheets[0].width - (60 + 5.6)) < 1e-9, "auto length = last object + end margin");
}

// portrait
{
  const f5 = zip({
    "label.xml": doc(
      text(1, 1, 10, 10, "p", [[1, 10, 400]]),
      'width="68pt" height="200pt" orientation="portrait" autoLength="false"',
    ),
  });
  const r5 = await core.readLbx(f5);
  ok(r5.sheets[0].width === 68 && r5.sheets[0].height === 200, "portrait size");
}

// ---------- 4. errors ----------
await rejects(core.readLbx(new Uint8Array(10)), /too short/, "short file");
await rejects(core.readLbx(new Uint8Array(100)), /ZIP directory not found/, "no zip");
{
  const ole = new Uint8Array(200);
  ole[0] = 0xd0;
  ole[1] = 0xcf;
  await rejects(core.readLbx(ole), /older label format/, "OLE .lbl");
}
await rejects(core.readLbx(zip({ "a.txt": "x" })), /does not contain label\.xml/, "no label.xml");
await rejects(core.readLbx(zip({ "label.xml": "<x/>" })), /no pt:document/, "not a label");
await rejects(core.readLbx(zip({ "label.xml": doc("") }, { encrypt: true })), /password/, "encrypted");
{
  const good = zip({ "label.xml": doc(text(1, 1, 5, 5, "x", [[1, 10, 400]])) });
  await rejects(core.readLbx(good.subarray(0, good.length - 30)), /ZIP|damaged|cut/, "truncated zip");
  const stored = zip({ "label.xml": doc(text(1, 1, 5, 5, "x", [[1, 10, 400]])) }, { deflate: false });
  ok((await core.readLbx(stored)).sheets[0].objects.length === 1, "stored (uncompressed) zip");
}

// ---------- 5. CSV ----------
ok(
  core.csvCell("=1+1") === "'=1+1" && core.csvCell('a"b') === '"a""b"' && core.csvCell("a\nb") === '"a\nb"',
  "csv escaping",
);
ok(core.textRows(res.sheets).length === 2, "text rows");

// ---------- 5b. split ----------
{
  const mk = (x, w) => ({ type: "image", x, y: 2, w, h: 20, file: "" });
  const sheet = {
    landscape: true,
    width: 200,
    height: 33.6,
    objects: [mk(5, 20), mk(27, 20), mk(60, 20), mk(83, 10)],
  };
  const parts = core.splitSheet(sheet, { minGap: 6 });
  ok(parts.length === 2, "split into 2 at the 13pt gap, not at 2pt gaps");
  ok(parts[0].objects.length === 2 && parts[1].objects.length === 2, "objects kept with their group");
  ok(
    Math.abs(parts[0].width - 53.5) < 1e-9 && parts[1].objects[0].x === 60 - 53.5,
    "cut in the middle of the gap, objects shifted",
  );
  ok(Math.abs(parts[0].width + parts[1].width - 200) < 1e-9, "parts cover the whole strip");
  ok(core.splitSheet(sheet, { minGap: 50 }).length === 1, "no split when no gap is large enough");
  ok(core.splitSheet({ ...sheet, objects: [] }).length === 1, "empty sheet");
  const poly = {
    type: "poly",
    x: 100,
    y: 0,
    w: 1,
    h: 30,
    points: [
      [100, 0],
      [100, 30],
    ],
  };
  const poly2 = {
    type: "poly",
    x: 5,
    y: 0,
    w: 1,
    h: 30,
    points: [
      [5, 0],
      [5, 30],
    ],
  };
  const p2 = core.splitSheet({ ...sheet, objects: [poly2, poly] }, { minGap: 6 });
  ok(p2.length === 2 && p2[1].objects[0].points[0][0] === 100 - p2[0].width, "poly points shifted");
  const tx = { type: "text", x: 33, y: 2, w: 10, h: 10 };
  const p3 = core.splitSheet({ ...sheet, objects: [mk(5, 20), tx, mk(60, 20)] }, { minGap: 6 });
  ok(
    p3.length === 2 && p3[0].objects.length === 2,
    "picture-less group joins its closer neighbour in picture strips",
  );
  const p4 = core.splitSheet(
    {
      ...sheet,
      objects: [
        { ...tx, x: 5 },
        { ...tx, x: 60 },
      ],
    },
    { minGap: 6 },
  );
  ok(p4.length === 2, "text-only strips still split");
}

// ---------- R2 additions ----------
{
  // CRC mismatch: flip one byte of stored label.xml data
  const good = zip({ "label.xml": doc(text(1, 1, 5, 5, "x", [[1, 10, 400]])) }, { deflate: false });
  const bad = good.slice();
  const i = Buffer.from(bad).indexOf("pt:document") + 3;
  bad[i] ^= 1;
  await rejects(core.readLbx(bad), /checksum/, "CRC mismatch rejected");
  // duplicate entry (case-insensitive)
  await rejects(
    core.readLbx(zip({ "label.xml": doc(""), "LABEL.XML": doc("") })),
    /same part twice/,
    "duplicate entries rejected",
  );
  // local header name differs from central directory
  const hm = good.slice();
  hm[30] = "L".charCodeAt(0);
  await rejects(core.readLbx(hm), /headers do not match/, "header mismatch rejected");
  // deep nesting
  let deep = text(1, 1, 5, 5, "x", [[1, 10, 400]]);
  for (let k = 0; k < 25; k++) deep = `<pt:group>${deep}</pt:group>`;
  await rejects(core.readLbx(zip({ "label.xml": doc(deep) })), /nested too deeply/, "deep nesting rejected");
  // one picture entry shared by several references is read once
  const sh = zip({
    "label.xml": doc(
      `<image:image>${os(1, 1, 5, 5)}<image:imageStyle fileName="A.bmp"/></image:image><image:image>${os(10, 1, 5, 5)}<image:imageStyle fileName="a.BMP"/></image:image>`,
    ),
    "A.bmp": bmp(),
  });
  const rs = await core.readLbx(sh);
  ok(rs.images.get("A.bmp") === rs.images.get("a.BMP"), "case-variant references share one decoded entry");
}
{
  // automatic line breaks in a fixed box (no shrink)
  const t = {
    type: "text",
    x: 0,
    y: 0,
    w: 30,
    h: 50,
    data: "aaa bbb ccc",
    chars: [..."aaa bbb ccc"],
    fonts: [..."aaa bbb ccc"].map(() => ({
      family: "Arial",
      weight: 400,
      italic: false,
      size: 10,
      color: "#000000",
    })),
    defFont: { size: 10 },
    control: "FIXEDFRAME",
    autoLF: true,
    shrink: false,
    hAlign: "LEFT",
    vAlign: "TOP",
    lineSpace: 0,
    charSpace: 0,
  };
  const L = core.layoutText(t, core.approxMeasure);
  ok(L.lines.length === 3 && L.lines.every((l) => l.w <= 30 + 1e-6), "autoLF wraps at spaces inside the box");
  ok(
    core.layoutText({ ...t, autoLF: false }, core.approxMeasure).lines.length === 1,
    "no wrap without autoLF",
  );
  // vertical overflow beyond the label
  const tall = {
    ...t,
    autoLF: false,
    y: 25,
    h: 5,
    control: "FREE",
    data: "a\nb\nc",
    chars: [..."a\nb\nc"],
    fonts: [..."a\nb\nc"].map(() => t.fonts[0]),
  };
  ok(
    core.textOverflows({ width: 100, height: 30, objects: [tall] }, core.approxMeasure),
    "vertical overflow detected",
  );
  // flip
  const fl = core.sheetToSvg(
    {
      width: 50,
      height: 30,
      paperColor: "#FFFFFF",
      objects: [
        {
          type: "rect",
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          angle: 0,
          flip: "HORIZONTAL",
          shape: "RECTANGLE",
          roundness: 0,
          pen: { style: "SOLID", width: 1, color: "#000000" },
          brush: { style: "NULL", color: "#000000" },
        },
      ],
    },
    core.approxMeasure,
    () => null,
  );
  ok(fl.includes("scale(-1 1)"), "horizontal flip applied");
  // notes for unsupported settings
  const nt = core
    .sheetNotes(
      {
        objects: [
          { type: "image", file: "x", transparent: "#FFFFFF" },
          { ...t, fonts: [{ ...t.fonts[0], effect: "SHADOW" }] },
        ],
      },
      new Map([["x", {}]]),
    )
    .join(" ");
  ok(/transparent-colour/.test(nt) && /effects/.test(nt), "transparency/effects reported");
  // split never loses or cuts objects; objects at negative positions are kept
  const neg = {
    type: "poly",
    x: -3,
    y: 0,
    w: 1,
    h: 10,
    points: [
      [-3, 0],
      [-3, 10],
    ],
    pen: { width: 1 },
  };
  const img = (x) => ({ type: "image", x, y: 0, w: 10, h: 10, file: "" });
  const parts = core.splitSheet(
    { landscape: true, width: 100, height: 30, objects: [neg, img(0), img(40)] },
    { minGap: 6 },
  );
  ok(parts.reduce((a, p) => a + p.objects.length, 0) === 3, "split keeps every object");
  const wide = {
    type: "text",
    x: 12,
    y: 2,
    w: 2,
    h: 10,
    data: "WWWWWWWWWWWW",
    chars: [..."WWWWWWWWWWWW"],
    fonts: [..."WWWWWWWWWWWW"].map(() => t.fonts[0]),
    defFont: { size: 10 },
    control: "FREE",
    hAlign: "LEFT",
    vAlign: "TOP",
    lineSpace: 0,
    charSpace: 0,
  };
  const p2 = core.splitSheet(
    { landscape: true, width: 100, height: 30, objects: [img(0), wide, img(40)] },
    { minGap: 6, measure: core.approxMeasure },
  );
  ok(p2.length === 1, "no split when a cut would go through drawn text");
}

{
  // overlapping entries rejected: point the 2nd central entry at the 1st local header
  const two = zip({ "label.xml": doc(""), "b.bin": "xyz" }, { deflate: false });
  const buf = Buffer.from(two);
  const cd = buf.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  const cd2 = buf.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), cd + 4);
  buf.writeUInt32LE(0, cd2 + 42);
  await rejects(core.readLbx(new Uint8Array(buf)), /damaged|overlaps|match/, "overlapping entries rejected");
  // the same picture used twice is embedded once in the SVG
  const two2 = zip({
    "label.xml": doc(
      `<image:image>${os(1, 1, 5, 5)}<image:imageStyle fileName="A.bmp"/></image:image><image:image>${os(10, 1, 5, 5)}<image:imageStyle fileName="A.bmp"/></image:image>`,
    ),
    "A.bmp": bmp(),
  });
  const r2 = await core.readLbx(two2);
  const sv = core.sheetToSvg(r2.sheets[0], core.approxMeasure, () => "data:image/png;base64,QUJD");
  ok(sv.split("QUJD").length === 2 && sv.split("<use ").length === 3, "picture embedded once, used twice");
  // drawn extent includes flip and stroke
  const tx = {
    type: "text",
    x: 10,
    y: 0,
    w: 4,
    h: 10,
    data: "WWWW",
    chars: [..."WWWW"],
    fonts: [..."WWWW"].map(() => ({
      family: "Arial",
      weight: 400,
      italic: false,
      size: 10,
      color: "#000000",
    })),
    defFont: { size: 10 },
    control: "FREE",
    hAlign: "LEFT",
    vAlign: "TOP",
    lineSpace: 0,
    charSpace: 0,
    angle: 0,
    flip: "NONE",
  };
  const e1 = core.drawnExtent(tx, core.approxMeasure);
  const e2 = core.drawnExtent({ ...tx, flip: "HORIZONTAL" }, core.approxMeasure);
  ok(e1[2] > 14 && e2[0] < 10 && Math.abs(e2[0] - (24 - e1[2])) < 1e-9, "flip mirrors the drawn extent");
  const rc = {
    type: "rect",
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    angle: 0,
    flip: "NONE",
    pen: { style: "SOLID", width: 2 },
  };
  ok(core.drawnExtent(rc)[0] === -1 && core.drawnExtent(rc)[2] === 11, "stroke width in extent");
}

// ---------- 6. TIFF ----------
{
  // 2x1 uncompressed RGB, little-endian
  const px = [255, 0, 0, 0, 0, 255];
  const entries = [
    [256, 3, 1, 2],
    [257, 3, 1, 1],
    [258, 3, 3, 0],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, 0],
    [277, 3, 1, 3],
    [278, 3, 1, 1],
    [279, 4, 1, 6],
  ];
  const ifdOff = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  const bpsOff = ifdOff + ifdSize;
  const dataOff = bpsOff + 6;
  const b = Buffer.alloc(dataOff + 6);
  b.write("II", 0);
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(ifdOff, 4);
  b.writeUInt16LE(entries.length, ifdOff);
  entries.forEach(([tag, type, count, val], i) => {
    const e = ifdOff + 2 + i * 12;
    b.writeUInt16LE(tag, e);
    b.writeUInt16LE(type, e + 2);
    b.writeUInt32LE(count, e + 4);
    if (tag === 258) b.writeUInt32LE(bpsOff, e + 8);
    else if (tag === 273) b.writeUInt32LE(dataOff, e + 8);
    else if (type === 3) b.writeUInt16LE(val, e + 8);
    else b.writeUInt32LE(val, e + 8);
  });
  b.writeUInt16LE(8, bpsOff);
  b.writeUInt16LE(8, bpsOff + 2);
  b.writeUInt16LE(8, bpsOff + 4);
  Buffer.from(px).copy(b, dataOff);
  const d = decodeTiff(new Uint8Array(b));
  ok(
    d.width === 2 &&
      d.height === 1 &&
      d.rgba[0] === 255 &&
      d.rgba[1] === 0 &&
      d.rgba[6] === 255 &&
      d.rgba[7] === 255,
    "tiff rgb decode",
  );
  ok(core.imageKind(new Uint8Array(b)) === "tiff", "tiff kind");
  let threw = false;
  try {
    decodeTiff(new Uint8Array(b.subarray(0, dataOff + 3)));
  } catch {
    threw = true;
  }
  ok(threw, "truncated tiff rejected");
  {
    // predictor 2 (horizontal differencing): stored deltas 255,0,0 then -255,0,255 -> pixels red, blue
    const ent2 = [...entries, [317, 3, 1, 2]].sort((x, y) => x[0] - y[0]);
    const ifd2 = 2 + ent2.length * 12 + 4;
    const bps2 = ifdOff + ifd2;
    const data2 = bps2 + 6;
    const c = Buffer.alloc(data2 + 6);
    c.write("II", 0);
    c.writeUInt16LE(42, 2);
    c.writeUInt32LE(ifdOff, 4);
    c.writeUInt16LE(ent2.length, ifdOff);
    ent2.forEach(([tag, type, count, val], i) => {
      const e = ifdOff + 2 + i * 12;
      c.writeUInt16LE(tag, e);
      c.writeUInt16LE(type, e + 2);
      c.writeUInt32LE(count, e + 4);
      if (tag === 258) c.writeUInt32LE(bps2, e + 8);
      else if (tag === 273) c.writeUInt32LE(data2, e + 8);
      else if (type === 3) c.writeUInt16LE(val, e + 8);
      else c.writeUInt32LE(val, e + 8);
    });
    c.writeUInt16LE(8, bps2);
    c.writeUInt16LE(8, bps2 + 2);
    c.writeUInt16LE(8, bps2 + 4);
    Buffer.from([255, 0, 0, 1, 0, 255]).copy(c, data2);
    const d2 = decodeTiff(new Uint8Array(c));
    ok(
      d2.rgba[0] === 255 && d2.rgba[4] === 0 && d2.rgba[5] === 0 && d2.rgba[6] === 255,
      "tiff predictor 2 decodes",
    );
  }
  const withTag = (tag, val) => {
    const c = Buffer.from(b);
    entries.forEach(([t0], i) => {
      if (t0 === tag) c.writeUInt16LE(val, ifdOff + 2 + i * 12 + 8);
    });
    return new Uint8Array(c);
  };
  for (const [tag, val, re] of [
    [259, 7, /compression/],
    [262, 5, /colour type/],
    [277, 2, /RGB TIFF needs|bit depths/],
  ]) {
    let m = "";
    try {
      decodeTiff(withTag(tag, val));
    } catch (e) {
      m = e.message;
    }
    ok(re.test(m), "tiff rejects tag " + tag + "=" + val + " (" + m + ")");
  }
}

// ---------- 7. optional real corpus ----------
if (process.env.SAMPLES) {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.lbx$/i.test(e.name) && !p.includes("__MACOSX")) files.push(p);
    }
  };
  walk(process.env.SAMPLES);
  let objs = 0;
  for (const f of files) {
    const r = await core.readLbx(new Uint8Array(fs.readFileSync(f)));
    for (const [, im] of r.images) {
      ok(im.kind !== "unknown", "image kind known in " + f);
      if (im.kind === "tiff") decodeTiff(im.bytes);
    }
    for (const sh of r.sheets) {
      objs += sh.objects.length;
      ok(sh.width > 0 && sh.height > 0, "sheet size " + f);
      for (const o of sh.objects) if (o.type === "text") ok(!o.mismatch, "runs match text in " + f);
      const sv = core.sheetToSvg(sh, core.approxMeasure, () => "data:,");
      ok(core.parseXml(sv).children[0].name === "svg", "svg well-formed " + f);
    }
  }
  ok(files.length > 0, "samples found");
  console.log(`samples: ${files.length} files, ${objs} objects`);
}

ok(
  core.csvCell("\uff1dSUM(A1)") === "'\uff1dSUM(A1)" &&
    core.csvCell("  =1") === "'  =1" &&
    core.csvCell("\tx") === "'\tx" &&
    core.csvCell("  plain") === "  plain" &&
    core.csvCell("1×2 Tile") === "1×2 Tile",
  "csv formula guard: full-width, leading space, control characters",
);
// an unknown object in any namespace is reported, not silently dropped
{
  const r = await core.readLbx(
    zip({ "label.xml": doc(`<cable:cable>${os(5, 2, 20, 20)}</cable:cable>` + text(40, 2, 20, 20, "A", [])) }),
  );
  const u = r.sheets[0].objects.filter((o) => o.type === "unknown");
  ok(u.length === 1 && u[0].tag === "cable:cable", "unknown object with other prefix kept");
  ok(/unsupported type are not drawn/.test(core.sheetNotes(r.sheets[0], r.images).join(" ")), "unknown object reported");
}
// a very long polyline and very long wrapped text must not overflow the call stack
{
  const pts = Array.from({ length: 300000 }, (_, i) => `${(i * 0.001).toFixed(3)},${(i % 50) * 0.5}`).join(" ");
  const longPoly = zip({
    "label.xml": doc(
      `<draw:poly>${os(5, 2, 300, 25)}<draw:polyStyle shape="LINE"><draw:polyOrgPos x="5pt" y="2pt"/><draw:polyLinePoints points="${pts}"/></draw:polyStyle></draw:poly>`,
    ),
  });
  const r = await core.readLbx(longPoly);
  const parts = core.splitSheet(r.sheets[0], { minGap: 5.67, measure: core.approxMeasure });
  ok(parts.length === 1, "long polyline: split works");
  ok(core.sheetToSvg(r.sheets[0], core.approxMeasure, () => null).includes("<polyline"), "long polyline drawn");
  const longText = zip({
    "label.xml": doc(
      `<text:text>${os(5, 2, 20, 25)}${font(10)}<text:textControl control="FIXEDFRAME" shrink="false" autoLF="true"/><text:textAlign horizontalAlignment="LEFT" verticalAlignment="TOP"/><text:textStyle vertical="false" charSpace="0" lineSpace="0"/><pt:data>${"X ".repeat(200000)}</pt:data></text:text>`,
    ),
  });
  const r2 = await core.readLbx(longText);
  ok(core.textOverflows(r2.sheets[0], core.approxMeasure) === true, "very long wrapped text measured");
}

console.log(`ALL OK (${n} checks)`);
