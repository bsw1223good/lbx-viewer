// Minimal baseline TIFF decoder for the images P-touch Editor stores inside .lbx files.
// Supports: uncompressed, PackBits and LZW; 1-bit, 8-bit grey, RGB and RGBA (8 bits per sample);
// little- and big-endian; strips. Returns { width, height, rgba: Uint8ClampedArray }.

export class TiffError extends Error {}

const MAX_PIXELS = 40_000_000;

export function decodeTiff(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.length < 8) throw new TiffError("TIFF too short");
  const le = b[0] === 0x49 && b[1] === 0x49;
  if (!le && !(b[0] === 0x4d && b[1] === 0x4d)) throw new TiffError("not a TIFF");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (o) => {
    if (o + 2 > b.length) throw new TiffError("TIFF cut off");
    return dv.getUint16(o, le);
  };
  const u32 = (o) => {
    if (o + 4 > b.length) throw new TiffError("TIFF cut off");
    return dv.getUint32(o, le);
  };
  if (u16(2) !== 42) throw new TiffError("not a classic TIFF");
  const ifd = u32(4);
  const n = u16(ifd);
  if (n > 500) throw new TiffError("TIFF has too many tags");
  const tags = new Map();
  let tagValues = 0;
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    const tag = u16(e);
    const type = u16(e + 2);
    const count = u32(e + 4);
    const size = { 1: 1, 2: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4 }[type] || 0;
    if (!size) continue;
    tagValues += count;
    if (count > 1_000_000 || tagValues > 2_000_000) throw new TiffError("TIFF tags too large");
    const total = size * count;
    const off = total <= 4 ? e + 8 : u32(e + 8);
    if (off + total > b.length) throw new TiffError("TIFF cut off");
    const vals = [];
    for (let k = 0; k < count; k++) {
      const p = off + k * size;
      vals.push(size === 1 ? b[p] : size === 2 ? u16(p) : u32(p));
    }
    tags.set(tag, vals);
  }
  const one = (t, d) => (tags.has(t) ? tags.get(t)[0] : d);
  const width = one(256, 0);
  const height = one(257, 0);
  if (!width || !height) throw new TiffError("TIFF has no size");
  if (width * height > MAX_PIXELS) throw new TiffError("image too large");
  const bps = tags.get(258) || [1];
  const comp = one(259, 1);
  const photo = one(262, 1);
  const spp = one(277, 1);
  const planar = one(284, 1);
  const predictor = one(317, 1);
  const extra = tags.get(338) || [];
  const offsets = tags.get(273);
  const counts = tags.get(279);
  const rps = one(278, height);
  if (!offsets || !counts || offsets.length !== counts.length) throw new TiffError("TIFF has no image data");
  const bits = bps[0];
  if (planar !== 1) throw new TiffError("planar TIFF not supported");
  if (![0, 1, 2].includes(photo)) throw new TiffError(`TIFF colour type ${photo} not supported`);
  if (!(spp >= 1 && spp <= 4)) throw new TiffError("unsupported number of colour samples");
  if (bps.length !== spp && bps.length !== 1) throw new TiffError("TIFF bit depths do not match the samples");
  if (![1, 2].includes(predictor)) throw new TiffError("TIFF predictor not supported");
  if (one(266, 1) !== 1) throw new TiffError("TIFF fill order not supported");
  if (one(274, 1) !== 1) throw new TiffError("rotated TIFF orientation not supported");
  if (one(339, 1) !== 1) throw new TiffError("TIFF sample format not supported");
  if (photo === 2 && !(spp === 3 || spp === 4)) throw new TiffError("RGB TIFF needs 3 or 4 samples");
  if (photo !== 2 && !(spp === 1 || spp === 2)) throw new TiffError("grey TIFF needs 1 or 2 samples");
  if (extra.length > 1 || (spp - (photo === 2 ? 3 : 1) !== extra.length && tags.has(338)))
    throw new TiffError("TIFF extra samples not supported");
  if (predictor === 2 && bits !== 8) throw new TiffError("TIFF predictor not supported for this bit depth");
  if (!bps.every((x) => x === bits)) throw new TiffError("mixed bit depths not supported");
  if (!(bits === 8 || (bits === 1 && spp === 1))) throw new TiffError(`${bits}-bit TIFF not supported`);
  if (![1, 5, 32773].includes(comp)) throw new TiffError(`TIFF compression ${comp} not supported`);
  const rowBytes = Math.ceil((width * spp * bits) / 8);
  if (rowBytes * height > 200 * 1024 * 1024) throw new TiffError("image too large");
  // compressed data cannot be larger than the file itself (uncompressed must fit exactly)
  if (comp === 1 && counts.reduce((a, c) => a + c, 0) > b.length) throw new TiffError("TIFF cut off");
  const raw = new Uint8Array(rowBytes * height);
  let pos = 0;
  for (let s = 0; s < offsets.length && pos < raw.length; s++) {
    const off = offsets[s];
    const len = counts[s];
    if (off + len > b.length) throw new TiffError("TIFF cut off");
    const src = b.subarray(off, off + len);
    const want = Math.min(raw.length - pos, rowBytes * rps);
    let dec;
    if (comp === 1) dec = src.subarray(0, want);
    else if (comp === 32773) dec = packBits(src, want);
    else dec = lzw(src, want);
    if (dec.length < want) throw new TiffError("TIFF strip is short");
    raw.set(dec.subarray(0, want), pos);
    pos += want;
  }
  if (pos < raw.length) throw new TiffError("TIFF image data is incomplete");
  if (predictor === 2 && bits === 8) {
    for (let y = 0; y < height; y++) {
      const r = y * rowBytes;
      for (let i = spp; i < width * spp; i++) raw[r + i] = (raw[r + i] + raw[r + i - spp]) & 255;
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const assoc = extra[0] === 1; // premultiplied alpha
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (bits === 1) {
        const bit = (raw[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
        const v = photo === 0 ? (bit ? 0 : 255) : bit ? 255 : 0;
        rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
        rgba[o + 3] = 255;
        continue;
      }
      const p = y * rowBytes + x * spp;
      if (photo === 2) {
        if (spp < 3) throw new TiffError("RGB TIFF with too few samples");
        let r = raw[p],
          g = raw[p + 1],
          bl = raw[p + 2];
        const a = spp >= 4 && extra[0] !== 0 ? raw[p + 3] : 255;
        if (assoc && a > 0 && a < 255) {
          r = Math.min(255, (r * 255) / a);
          g = Math.min(255, (g * 255) / a);
          bl = Math.min(255, (bl * 255) / a);
        }
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = bl;
        rgba[o + 3] = a;
      } else {
        let v = raw[p];
        if (photo === 0) v = 255 - v;
        rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
        rgba[o + 3] = spp >= 2 && extra[0] !== 0 ? raw[p + 1] : 255;
      }
    }
  }
  return { width, height, rgba };
}

function packBits(src, want) {
  const out = new Uint8Array(want);
  let i = 0,
    o = 0;
  while (i < src.length && o < want) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) {
      for (let k = 0; k <= n && o < want && i < src.length; k++) out[o++] = src[i++];
    } else if (n !== -128) {
      const v = src[i++];
      for (let k = 0; k < 1 - n && o < want; k++) out[o++] = v;
    }
  }
  return out.subarray(0, o);
}

function lzw(src, want) {
  const out = new Uint8Array(want);
  let o = 0;
  let bitPos = 0;
  const total = src.length * 8;
  let dict = [];
  let width = 9;
  const reset = () => {
    dict = [];
    for (let i = 0; i < 256; i++) dict.push([i]);
    dict.push(null, null);
    width = 9;
  };
  const read = () => {
    if (bitPos + width > total) return 257;
    let v = 0;
    for (let k = 0; k < width; k++) {
      const p = bitPos + k;
      v = (v << 1) | ((src[p >> 3] >> (7 - (p & 7))) & 1);
    }
    bitPos += width;
    return v;
  };
  reset();
  let prev = null;
  for (;;) {
    const code = read();
    if (code === 257) break;
    if (code === 256) {
      reset();
      prev = null;
      continue;
    }
    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (code === dict.length && prev) entry = prev.concat(prev[0]);
    else throw new TiffError("TIFF LZW data is damaged");
    for (const v of entry) {
      if (o >= want) return out;
      out[o++] = v;
    }
    if (prev) dict.push(prev.concat(entry[0]));
    prev = entry;
    if (dict.length + 1 >= 1 << width && width < 12) width++;
    if (dict.length > 4096) throw new TiffError("TIFF LZW data is damaged");
  }
  return out.subarray(0, o);
}
