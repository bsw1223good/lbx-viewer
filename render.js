// Browser-only helpers shared by the viewer page and the batch tool: text measuring, decoding
// embedded pictures to PNG data URLs, and drawing an SVG into a PNG. All with size limits.
import { cssFontFamily, LbxError } from "./core.js";
import { decodeTiff, TiffError } from "./tiff.js";

export const RENDER_LIMITS = {
  maxImagePixels: 40_000_000, // one embedded picture
  maxFilePixels: 150_000_000, // all pictures of one label file together
  maxOutputPixels: 60_000_000, // one exported PNG
};

const mctx = document.createElement("canvas").getContext("2d");
export function measure(text, font) {
  mctx.font = `${font.italic ? "italic " : ""}${font.weight} 100px ${cssFontFamily(font.family)}`;
  return (mctx.measureText(text).width / 100) * font.size;
}

// Picture size from the file header, so huge pictures are refused before they are decoded.
export function headerSize(b, kind) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    if (kind === "png" && b.length >= 24) return [dv.getUint32(16), dv.getUint32(20)];
    if (kind === "bmp" && b.length >= 26) {
      const hs = dv.getUint32(14, true);
      if (hs === 12) return [dv.getUint16(18, true), dv.getUint16(20, true)];
      return [Math.abs(dv.getInt32(18, true)), Math.abs(dv.getInt32(22, true))];
    }
    if (kind === "gif" && b.length >= 10) return [dv.getUint16(6, true), dv.getUint16(8, true)];
    if (kind === "jpeg") {
      let p = 2;
      while (p + 9 < b.length) {
        if (b[p] !== 0xff) return null;
        const m = b[p + 1];
        const len = dv.getUint16(p + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
          return [dv.getUint16(p + 7), dv.getUint16(p + 5)];
        p += 2 + len;
      }
    }
  } catch {
    return null;
  }
  return null;
}

// budget: { pixels } shared across one label file. Returns a PNG data URL.
export async function imageToPngDataUrl(img, budget) {
  let w, h, draw;
  if (img.kind === "tiff") {
    const d = decodeTiff(img.bytes);
    w = d.width;
    h = d.height;
    draw = (ctx) => ctx.putImageData(new ImageData(d.rgba, d.width, d.height), 0, 0);
  } else {
    const type = { bmp: "image/bmp", png: "image/png", jpeg: "image/jpeg", gif: "image/gif" }[img.kind];
    if (!type) throw new LbxError("unknown picture format");
    const hs = headerSize(img.bytes, img.kind);
    if (!hs || !(hs[0] > 0 && hs[1] > 0)) throw new LbxError("picture header is damaged");
    if (hs[0] * hs[1] > RENDER_LIMITS.maxImagePixels) throw new LbxError("picture is too large");
    const bmp = await createImageBitmap(new Blob([img.bytes], { type }));
    w = bmp.width;
    h = bmp.height;
    draw = (ctx) => {
      ctx.drawImage(bmp, 0, 0);
      bmp.close?.();
    };
  }
  if (w * h > RENDER_LIMITS.maxImagePixels) throw new LbxError("picture is too large");
  budget.pixels += w * h;
  if (budget.pixels > RENDER_LIMITS.maxFilePixels)
    throw new LbxError("pictures of this file are too large in total");
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) throw new LbxError("not enough memory for this picture");
  draw(ctx);
  const url = c.toDataURL("image/png");
  c.width = c.height = 0;
  if (!url.startsWith("data:image/png;base64,") || url.length < 40)
    throw new LbxError("picture could not be converted");
  return url;
}

// Decodes every distinct picture once (several names may share one ZIP entry).
// Returns { hrefs: Map(name -> dataURL), bad: [names] }.
export async function decodeImages(images, isCurrent = () => true) {
  const budget = { pixels: 0 };
  const byImg = new Map();
  const hrefs = new Map();
  const bad = [];
  for (const [name, img] of images) {
    if (!isCurrent()) return null;
    if (!byImg.has(img)) {
      try {
        byImg.set(img, await imageToPngDataUrl(img, budget));
      } catch (e) {
        byImg.set(img, null);
        // LbxError and TiffError messages are written for people; anything else is unexpected
        bad.push(`${name} (${e instanceof LbxError || e instanceof TiffError ? e.message : "unreadable"})`);
        continue;
      }
    }
    const u = byImg.get(img);
    if (u) hrefs.set(name, u);
  }
  return { hrefs, bad };
}

// Draws an SVG (sizes in points) into a PNG at `dpi`. Always settles; frees what it creates.
export function svgToPng(svg, widthPt, heightPt, dpi) {
  return new Promise((resolve, reject) => {
    const scale = dpi / 72;
    const w = Math.max(1, Math.round(widthPt * scale));
    const h = Math.max(1, Math.round(heightPt * scale));
    if (!(w * h <= RENDER_LIMITS.maxOutputPixels) || w > 32000 || h > 32000)
      return reject(new LbxError("The image would be too large at this resolution; choose a lower one."));
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const img = new Image();
    const fail = (msg) => {
      URL.revokeObjectURL(url);
      reject(new LbxError(msg));
    };
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        if (!ctx) return fail("Not enough memory to draw the image.");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        c.toBlob((b) => {
          c.width = c.height = 0;
          if (b) resolve(b);
          else reject(new LbxError("Could not create the PNG (not enough memory?)."));
        }, "image/png");
      } catch (e) {
        fail("Could not draw the label: " + (e.message || e));
      }
    };
    img.onerror = () => fail("Could not draw the label.");
    img.src = url;
  });
}
