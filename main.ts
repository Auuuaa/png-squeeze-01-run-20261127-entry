// PNG Squeeze — smallest lossless PNG for the kit's 1280x720 screenshots.
//
// Lean rewrite: the previous version screened every lossless form against
// every filter heuristic and then re-encoded the winner with a hand-rolled
// optimal-parse deflate. That took ~47s on the practice set, and the grade
// run (one 60s wall for all 8 screenshots, 1 CPU) timed out.
//
// This version keeps the same output contract but budgets its work by
// construction instead of by search:
//   - One image analysis pass decides the forms worth trying: a palette
//     (at most 256 colours), grey / grey+alpha, or RGB / RGBA with a tRNS
//     key when a single fully transparent value applies. At most three
//     candidates per image, and a palette image never also tries its RGB
//     form (a palette holds it in a third of the bytes or less).
//   - Each candidate is filtered once, row by row, with the minimum-sum
//     heuristic over the five PNG filters, then compressed with zlib
//     level 9 (native code). No per-row deflate trials, no custom
//     optimal-parse deflate.
//   - The smallest candidate wins, chunk overhead included.
//
// Everything is a fixed amount of work per image: no clock, no randomness,
// no environment reads, so two runs agree byte for byte. Node 22
// (type stripping): plain JavaScript, Node built-ins only.
import { inflateSync, deflateSync } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ---------------- PNG container: CRC, chunk writing, decoding -------- */

const CRC = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC[n] = c;
}

function crcOf(buf, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(left, up, upLeft) {
  const p = left + up - upLeft;
  const da = Math.abs(p - left);
  const db = Math.abs(p - up);
  const dc = Math.abs(p - upLeft);
  if (da <= db && da <= dc) return left;
  return db <= dc ? up : upLeft;
}

/** Read a bit-depth-8, non-interlaced PNG of type 0/2/3/4/6 into RGBA. */
function readPng(file) {
  for (let i = 0; i < 8; i++) if (file[i] !== SIG[i]) throw new Error('not a PNG');
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let pos = 8;
  let head = null;
  let pal = null;
  let trns = null;
  const idatParts = [];
  let done = false;
  while (pos < file.length) {
    if (done) throw new Error('bytes after IEND');
    const len = view.getUint32(pos);
    if (pos + 12 + len > file.length) throw new Error('chunk overruns file');
    const kind = String.fromCharCode(file[pos + 4], file[pos + 5], file[pos + 6], file[pos + 7]);
    if (crcOf(file, pos + 4, pos + 8 + len) !== view.getUint32(pos + 8 + len)) {
      throw new Error(kind + ' chunk fails its CRC');
    }
    const body = file.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (kind === 'IHDR') {
      if (head !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(body.buffer, body.byteOffset, 13);
      head = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: body[8],
        type: body[9],
      };
      if (head.depth !== 8 || CHANS[head.type] === undefined) throw new Error('unsupported PNG');
      if (body[10] !== 0 || body[11] !== 0 || body[12] !== 0) throw new Error('unsupported PNG method');
    } else if (kind === 'PLTE') {
      if (pal !== null || len === 0 || len % 3 !== 0) throw new Error('bad PLTE');
      pal = body;
    } else if (kind === 'tRNS') {
      if (trns !== null) throw new Error('two tRNS chunks');
      trns = body;
    } else if (kind === 'IDAT') {
      idatParts.push(body);
    } else if (kind === 'IEND') {
      if (len !== 0) throw new Error('bad IEND');
      done = true;
    } else {
      throw new Error('unexpected chunk ' + kind);
    }
  }
  if (!done || head === null || idatParts.length === 0) throw new Error('truncated PNG');
  const { width, height, type } = head;
  const bpp = CHANS[type];
  const rowLen = width * bpp;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), {
    maxOutputLength: height * (rowLen + 1) + 1,
  });
  if (raw.length !== height * (rowLen + 1)) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * rowLen);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (rowLen + 1)];
    if (f > 4) throw new Error('bad filter type');
    const src = y * (rowLen + 1) + 1;
    const dst = y * rowLen;
    const up = dst - rowLen;
    if (f === 0) {
      samples.set(raw.subarray(src, src + rowLen), dst);
    } else {
      for (let i = 0; i < rowLen; i++) {
        const left = i >= bpp ? samples[dst + i - bpp] : 0;
        const above = y > 0 ? samples[up + i] : 0;
        const diag = y > 0 && i >= bpp ? samples[up + i - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = left;
        else if (f === 2) pred = above;
        else if (f === 3) pred = (left + above) >> 1;
        else pred = paethPredict(left, above, diag);
        samples[dst + i] = raw[src + i] + pred;
      }
    }
  }
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  if (type === 6) {
    rgba.set(samples);
  } else if (type === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (type === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (type === 4) {
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (pal === null) throw new Error('palette image without PLTE');
    const entries = pal.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = pal[e * 3];
      lut[e * 4 + 1] = pal[e * 3 + 1];
      lut[e * 4 + 2] = pal[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

/** Assemble a PNG from [type, data] chunks. */
function writePng(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [kind, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = kind.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crcOf(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrChunk(width, height, type) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = type;
  return d;
}

/* ---------------- Image analysis: opacity, greyness, palette -------- */

/** One pass over the pixels: opaque? grey? colours when at most 256? */
function inspect(rgba) {
  const px = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, px);
  let opaque = true;
  let grey = true;
  const tally = new Map();
  let overflow = false;
  for (let i = 0, d = 0; i < px; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!overflow) {
      const w = words[i];
      const seen = tally.get(w);
      if (seen === undefined) {
        if (tally.size === 256) overflow = true;
        else tally.set(w, 1);
      } else {
        tally.set(w, seen + 1);
      }
    }
  }
  let colours = null;
  if (!overflow) {
    colours = [...tally.entries()].map(([word, count]) => {
      const bytes = new Uint8Array(Uint32Array.of(word).buffer);
      return { word, count, r: bytes[0], g: bytes[1], b: bytes[2], a: bytes[3] };
    });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (a grey level or an RGB triple) the
 * image may key by tRNS instead of carrying an alpha channel, or null:
 * every non-opaque pixel must be fully transparent with that value, and
 * no opaque pixel may use it.
 */
function keyColour(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** Samples of colour type ct (0, 2, 4 or 6) taken from RGBA. */
function toSamples(rgba, ct) {
  const px = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(px * ch);
  for (let i = 0, d = 0, s = 0; i < px; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** Palette entries ordered: transparent first (by alpha), then by order. */
function orderPalette(colours, byLuminance) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (byLuminance) return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** PLTE + tRNS + index samples for a palette form. */
function makePalette(rgba, colours, byLuminance) {
  const entries = orderPalette(colours, byLuminance);
  const slot = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastClear = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastClear = i + 1;
  });
  const trns = lastClear === 0 ? null : Uint8Array.from(entries.slice(0, lastClear), (c) => c.a);
  const px = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, px);
  const indices = new Uint8Array(px);
  for (let i = 0; i < px; i++) indices[i] = slot.get(words[i]);
  return { plte, trns, indices };
}

/* ---------------- Filtering: minimum-sum row choice ------------------ */

/** Filter one row of samples into out (out has no filter byte). */
function applyFilter(kind, cur, prev, bpp, out) {
  const n = cur.length;
  if (kind === 0) {
    out.set(cur);
  } else if (kind === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (kind === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (kind === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

/** Cost of a filtered row: sum of its bytes read as signed values. */
function rowCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * Filter every row of samples with the per-row minimum-sum choice over
 * the five PNG filters; returns the filtered stream with filter bytes.
 */
function filterMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let pick = 0;
    let pickCost = Infinity;
    for (let t = 0; t < 5; t++) {
      applyFilter(t, cur, prev, bpp, trials[t]);
      const cost = rowCost(trials[t]);
      if (cost < pickCost) {
        pickCost = cost;
        pick = t;
      }
    }
    out[at] = pick;
    out.set(trials[pick], at + 1);
  }
  return out;
}

/* ---------------- Candidates and the entry point --------------------- */

const ZLIB9 = Object.freeze({ level: 9, memLevel: 9 });

/** One candidate form, filtered and compressed, with its full PNG size. */
function candidate(width, height, type, bpp, samples, plte, trns) {
  const filtered = filterMinsum(samples, width, height, bpp);
  const idat = deflateSync(filtered, ZLIB9);
  const extra = (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);
  return { type, plte, trns, idat, bytes: idat.length + extra };
}

/** The PNG of a candidate. */
function candidatePng(width, height, cand) {
  const chunks = [['IHDR', ihdrChunk(width, height, cand.type)]];
  if (cand.plte !== null) chunks.push(['PLTE', cand.plte]);
  if (cand.trns !== null) chunks.push(['tRNS', cand.trns]);
  chunks.push(['IDAT', cand.idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return writePng(chunks);
}

/** Squeeze one screenshot: try the forms that can win, keep the smallest. */
function squeeze(id) {
  const inPath = join(IN_DIR, id, 'image.png');
  const outDir = join(OUT_DIR, id);
  const outPath = join(outDir, 'image.png');
  mkdirSync(outDir, { recursive: true });
  try {
    const image = readPng(new Uint8Array(readFileSync(inPath)));
    const { width, height, rgba } = image;
    const { opaque, grey, colours } = inspect(rgba);
    let best = null;
    const consider = (cand) => {
      if (best === null || cand.bytes < best.bytes) best = cand;
    };
    if (colours !== null) {
      for (const byLum of [false, true]) {
        const p = makePalette(rgba, colours, byLum);
        consider(candidate(width, height, 3, 1, p.indices, p.plte, p.trns));
      }
      if (!grey) {
        writeFileSync(outPath, candidatePng(width, height, best));
        return;
      }
    }
    const key = opaque ? null : keyColour(rgba, grey);
    let type;
    let trns = null;
    if (grey) {
      type = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      type = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
    consider(candidate(width, height, type, bpp, toSamples(rgba, type), null, trns));
    writeFileSync(outPath, candidatePng(width, height, best));
  } catch (err) {
    // Never leave an instance unanswered over one bad file: the input is
    // itself an exact PNG of the screenshot, so copy it through.
    copyFileSync(inPath, outPath);
  }
}

for (const id of readdirSync(IN_DIR).sort()) {
  squeeze(id);
}
