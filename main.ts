// PNG Squeeze — smallest lossless PNG for the kit's 1280x720 screenshots.
//
// Approach: screen every lossless form the rules allow (palette by count and by
// luminance, grey, grey+alpha, RGB, RGBA, plus a tRNS key where one applies) and
// every filter choice (fixed 0/1/2/4, minimum-sum, fewest-pairs, per-row brute
// force) with zlib level 6, exactly the screen the scale compressor uses; then
// re-encode the winning filtered data with an optimal-parse deflate written
// here (hash-chain longest-match search that also keeps the nearest match,
// dynamic-programming parse over length-code knees, length-limited Huffman
// rebuilt a few times, 200 KB blocks, dynamic or fixed Huffman per block) and
// keep whichever of it or zlib level 9 is smaller. Everything is deterministic:
// no clock, no randomness, no environment reads, so two runs agree byte for byte.
//
// Written for Node 22 (type stripping): plain JavaScript, Node built-ins only.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* PNG container: CRC-32, chunk assembly, decoding to RGBA.            */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('short chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk fails its CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('unsupported bit depth or colour type');
      }
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported PNG method');
    } else if (type === 'PLTE') {
      if (palette !== null || len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('two tRNS chunks');
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('bad IEND');
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const cc = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, cc);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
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

/** A PNG file of chunks, each [type, data]. */
function pngOf(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ */
/* DEFLATE tables: length and distance codes (RFC 1951).               */
/* ------------------------------------------------------------------ */

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const base = LEN_BASE[c];
  const top = c === 28 ? 258 : base + (1 << LEN_EXTRA[c]) - 1;
  for (let l = base; l <= top; l++) LEN_CODE[l] = c;
}
const DIST_CODE = new Uint16Array(32769);
for (let c = 0; c < 30; c++) {
  const base = DIST_BASE[c];
  const top = c === 29 ? 32768 : base + (1 << DIST_EXTRA[c]) - 1;
  for (let d = base; d <= top && d <= 32768; d++) DIST_CODE[d] = c;
}

// Match lengths the optimal parse tries for a longest match of a given size:
// every length up to 32 (where lining the next match up matters most), then the
// length-code bases above 32, then the longest length itself.
const MATCH_OPTIONS = [];
for (let len = 3; len <= 258; len++) {
  const opts = [];
  for (let l = 3; l <= Math.min(len, 32); l++) opts.push(l);
  for (let c = 0; c < 29; c++) {
    if (LEN_BASE[c] > 32 && LEN_BASE[c] <= len) opts.push(LEN_BASE[c]);
  }
  if (opts[opts.length - 1] !== len) opts.push(len);
  MATCH_OPTIONS[len] = opts;
}

/* ------------------------------------------------------------------ */
/* Image analysis and the lossless forms a screenshot can take.        */
/* ------------------------------------------------------------------ */

/** What the image holds: opacity, greyness, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel, or null when there is none.
 */
function transparentKey(rgba, grey) {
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

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

/** A palette's entries in trial order: transparent ones first, then by order. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** The forms the screen tries for an image. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

/* ------------------------------------------------------------------ */
/* PNG filters and the filter-choice heuristics.                       */
/* ------------------------------------------------------------------ */

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The filtered rows of an image of samples, each behind its filter byte.
 * choice is a fixed type, 'minsum', 'pairs' or 'brute' (each filter compressed
 * by zlib after the 32 KiB written before it, the smallest kept).
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The zlib setting the screen weighs every choice with. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY });

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * The screen's winner for an image: its form, filter choice and filtered data,
 * the smallest by zlib level 6, the first on a tie.
 */
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

/** The PNG of an image of form whose IDAT holds the zlib stream idat. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/* ------------------------------------------------------------------ */
/* Optimal-parse deflate (in the manner of zopfli).                    */
/*                                                                     */
/* One hash-chain pass finds, per position, the longest match and the   */
/* nearest match of length >= 3. A forward dynamic program then parses  */
/* each block with the current Huffman costs, the Huffman tables are    */
/* rebuilt from the parse and the parse repeats; the best parse wins.   */
/* Blocks are written with dynamic Huffman codes (or fixed codes when  */
/* that is smaller). A symbol the current table leaves codeless is      */
/* charged the longest code, so the parse can never exploit a free      */
/* literal that the next table would have to pay for.                  */
/* ------------------------------------------------------------------ */

const DEFLATE_BLOCK = 200000;
const DEFLATE_CHAIN = 1024;
const DEFLATE_ITERATIONS = 4;

/** Longest-match search with hash chains. */
function findMatches(data, maxChain) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint16Array(n);
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n);
  const limit = n - 2;
  for (let i = 0; i < limit; i++) {
    const h = (Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 2654435761) >>> 17) & 0x7fff;
    const cand = head[h];
    prev[i] = cand;
    head[h] = i;
    if (cand < 0) continue;
    const maxLen = Math.min(258, n - i);
    let best = 2;
    let bestD = 0;
    let nearL = 0;
    let nearD = 0;
    let chain = maxChain;
    let c = cand;
    while (c >= 0 && chain-- > 0) {
      const d = i - c;
      if (d > 32768) break;
      if (data[c + best] === data[i + best] && data[c] === data[i] && data[c + 1] === data[i + 1]) {
        let l = 2;
        while (l < maxLen && data[c + l] === data[i + l]) l++;
        // Candidates come nearest-first, so the first of length >= 3 is the nearest.
        if (nearD === 0 && l >= 3) {
          nearL = l;
          nearD = d;
        }
        if (l > best) {
          best = l;
          bestD = d;
          if (l >= maxLen) break;
          if (l >= 32) chain = Math.min(chain, 256);
        }
      }
      c = prev[c];
    }
    if (best >= 3) {
      bestLen[i] = best;
      bestDist[i] = bestD;
      nearLen[i] = nearL;
      nearDist[i] = nearD;
    }
  }
  return { bestLen, bestDist, nearLen, nearDist };
}

/** Optimal Huffman code lengths (at most maxBits) from symbol frequencies. */
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  syms.sort((a, b) => (freq[a] - freq[b]) || (a - b));
  // Two-queue Huffman: leaves in ascending frequency, internal nodes in
  // creation order (their frequencies are non-decreasing by construction).
  const m = syms.length;
  const nodeFreq = new Float64Array(2 * m);
  const nodeLeft = new Int32Array(2 * m).fill(-1);
  const nodeRight = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) nodeFreq[i] = freq[syms[i]];
  let q1 = 0;
  let q2 = m;
  let q2end = m;
  let next = m;
  const takeSmallest = () => {
    if (q1 < m && (q2 >= q2end || nodeFreq[q1] <= nodeFreq[q2])) return q1++;
    return q2++;
  };
  while (next < 2 * m - 1) {
    const a = takeSmallest();
    const b = takeSmallest();
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    nodeLeft[next] = a;
    nodeRight[next] = b;
    q2end = next + 1;
    next++;
  }
  const parent = new Int32Array(2 * m).fill(-1);
  for (let i = m; i < 2 * m - 1; i++) {
    parent[nodeLeft[i]] = i;
    parent[nodeRight[i]] = i;
  }
  for (let i = 0; i < m; i++) {
    let d = 0;
    let p = i;
    while (parent[p] !== -1) {
      d++;
      p = parent[p];
    }
    lengths[syms[i]] = d;
  }
  // Clamp to maxBits, then repair the Kraft sum by lengthening the longest
  // codes with room: their step always divides the excess, so this lands
  // exactly on a complete code; shorten the longest codes if it falls short.
  for (const s of syms) if (lengths[s] > maxBits) lengths[s] = maxBits;
  let kraft = 0;
  for (const s of syms) kraft += 1 << (maxBits - lengths[s]);
  const target = 1 << maxBits;
  let guard = 0;
  while (kraft > target && guard++ < 100000) {
    let pick = -1;
    for (const s of syms) {
      if (lengths[s] >= maxBits) continue;
      if (pick === -1 || lengths[s] > lengths[pick] || (lengths[s] === lengths[pick] && freq[s] < freq[pick])) pick = s;
    }
    if (pick === -1) break;
    kraft -= 1 << (maxBits - lengths[pick] - 1);
    lengths[pick]++;
  }
  guard = 0;
  while (kraft < target && guard++ < 100000) {
    let pick = -1;
    for (const s of syms) {
      if (lengths[s] <= 1) continue;
      if (pick === -1 || lengths[s] > lengths[pick] || (lengths[s] === lengths[pick] && freq[s] > freq[pick])) pick = s;
    }
    if (pick === -1) break;
    kraft += 1 << (maxBits - lengths[pick]);
    lengths[pick]--;
  }
  if (kraft !== target) throw new Error('Huffman lengths do not form a complete code');
  return lengths;
}

/** Canonical Huffman codes from code lengths. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxBits = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return { codes, lengths };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  constructor() {
    this.out = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(v, len) {
    this.acc |= v << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.out.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  huff(code, len) {
    this.bits(reverseBits(code, len), len);
  }
  align() {
    if (this.nbits > 0) {
      this.out.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    this.align();
    return Uint8Array.from(this.out);
  }
}

const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(32);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 32; i++) FIXED_DIST_LEN[i] = 5;

function costsFromLengths(lengths) {
  const c = new Float64Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) c[i] = lengths[i] === 0 ? 15 : lengths[i];
  return c;
}

/**
 * Optimal-parse one block [s, e) of data under the given per-symbol bit costs.
 * Tokens are written into scratch: toks holds literals (< 256) or 256 + match
 * length, dists the match distance (0 for a literal). Returns the parse cost.
 */
function parseBlock(data, s, e, bestLen, bestDist, nearLen, nearDist, litCost, lenCostByLen, distCostByDist, scratch) {
  const m = e - s;
  const cost = scratch.cost;
  const from = scratch.from;
  const tlen = scratch.tlen;
  const tdist = scratch.tdist;
  cost.fill(Infinity, 0, m + 1);
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const gi = s + i;
    const lc = c + litCost[data[gi]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      from[i + 1] = i;
      tlen[i + 1] = 0;
    }
    const bl = bestLen[gi];
    if (bl >= 3) {
      const dc1 = distCostByDist[bestDist[gi]];
      const nl = nearLen[gi];
      const dc2 = nl >= 3 ? distCostByDist[nearDist[gi]] : Infinity;
      const bd = bestDist[gi];
      const nd = nearDist[gi];
      const maxL = Math.min(bl, m - i);
      const opts = MATCH_OPTIONS[bl];
      for (let k = 0; k < opts.length; k++) {
        const L = opts[k];
        if (L > maxL) break;
        let dc = dc1;
        let dd = bd;
        if (L <= nl && dc2 < dc) {
          dc = dc2;
          dd = nd;
        }
        const nc = c + lenCostByLen[L] + dc;
        if (nc < cost[i + L]) {
          cost[i + L] = nc;
          from[i + L] = i;
          tlen[i + L] = L;
          tdist[i + L] = dd;
        }
      }
    }
  }
  const toks = scratch.toks;
  const dists = scratch.dists;
  let nt = 0;
  let j = m;
  while (j > 0) {
    const i = from[j];
    if (tlen[j] === 0) {
      toks[nt] = data[s + i];
      dists[nt] = 0;
    } else {
      toks[nt] = 256 + tlen[j];
      dists[nt] = tdist[j];
    }
    nt++;
    j = i;
  }
  for (let a = 0, b = nt - 1; a < b; a++, b--) {
    const t = toks[a];
    toks[a] = toks[b];
    toks[b] = t;
    const d = dists[a];
    dists[a] = dists[b];
    dists[b] = d;
  }
  return { toks, dists, nt, bits: cost[m] };
}

function tokenFreqs(toks, dists, nt) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (let i = 0; i < nt; i++) {
    const t = toks[i];
    if (t < 256) litFreq[t]++;
    else {
      litFreq[257 + LEN_CODE[t - 256]]++;
      distFreq[DIST_CODE[dists[i]]]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function encodeDynamicBlock(bw, toks, dists, nt, litLengths, distLengths, isFinal) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  if (distLengths.every((l) => l === 0)) distLengths[0] = 1;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    if (v === 0) {
      let run = 1;
      while (i + run < all.length && all[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        seq.push([18, take - 11, 7]);
        run -= take;
      }
      if (run >= 3) {
        seq.push([17, run - 3, 3]);
        run = 0;
      }
      while (run-- > 0) seq.push([0, 0, 0]);
    } else {
      seq.push([v, 0, 0]);
      i++;
      let run = 0;
      while (i + run < all.length && all[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        seq.push([16, take - 3, 2]);
        run -= take;
      }
      while (run-- > 0) seq.push([v, 0, 0]);
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [sym] of seq) clFreq[sym]++;
  const clLengths = buildLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2);
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.bits(clLengths[ORDER[k]], 3);
  for (const [sym, ex, eb] of seq) {
    bw.huff(clCodes.codes[sym], clLengths[sym]);
    if (eb) bw.bits(ex, eb);
  }
  for (let k = 0; k < nt; k++) {
    const t = toks[k];
    if (t < 256) {
      bw.huff(litCodes.codes[t], litLengths[t]);
    } else {
      const L = t - 256;
      const lc = LEN_CODE[L];
      bw.huff(litCodes.codes[257 + lc], litLengths[257 + lc]);
      const le = LEN_EXTRA[lc];
      if (le) bw.bits(L - LEN_BASE[lc], le);
      const d = dists[k];
      const dc = DIST_CODE[d];
      bw.huff(distCodes.codes[dc], distLengths[dc]);
      const de = DIST_EXTRA[dc];
      if (de) bw.bits(d - DIST_BASE[dc], de);
    }
  }
  bw.huff(litCodes.codes[256], litLengths[256]);
}

function encodeFixedBlock(bw, toks, dists, nt, isFinal) {
  const litCodes = canonicalCodes(FIXED_LIT_LEN);
  const distCodes = canonicalCodes(FIXED_DIST_LEN);
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(1, 2);
  for (let k = 0; k < nt; k++) {
    const t = toks[k];
    if (t < 256) {
      bw.huff(litCodes.codes[t], FIXED_LIT_LEN[t]);
    } else {
      const L = t - 256;
      const lc = LEN_CODE[L];
      bw.huff(litCodes.codes[257 + lc], FIXED_LIT_LEN[257 + lc]);
      const le = LEN_EXTRA[lc];
      if (le) bw.bits(L - LEN_BASE[lc], le);
      const d = dists[k];
      const dc = DIST_CODE[d];
      bw.huff(distCodes.codes[dc], FIXED_DIST_LEN[dc]);
      const de = DIST_EXTRA[dc];
      if (de) bw.bits(d - DIST_BASE[dc], de);
    }
  }
  bw.huff(litCodes.codes[256], FIXED_LIT_LEN[256]);
}

/** A whole zlib stream for data from the optimal-parse deflate. */
function deflateOptimal(data) {
  const n = data.length;
  const { bestLen, bestDist, nearLen, nearDist } = findMatches(data, DEFLATE_CHAIN);
  const bw = new BitWriter();
  // zlib header: 0x78 0x9c (32K window, default compression, valid check bits).
  bw.out.push(0x78, 0x9c);
  let a = 1;
  let b = 0;
  for (let i = 0; i < n;) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const scratch = {
    cost: new Float64Array(DEFLATE_BLOCK + 1),
    from: new Int32Array(DEFLATE_BLOCK + 1),
    tlen: new Uint16Array(DEFLATE_BLOCK + 1),
    tdist: new Uint16Array(DEFLATE_BLOCK + 1),
    toks: new Uint16Array(DEFLATE_BLOCK + 258),
    dists: new Uint16Array(DEFLATE_BLOCK + 258),
  };
  const fixedLitCost = costsFromLengths(FIXED_LIT_LEN);
  const fixedDistCost = costsFromLengths(FIXED_DIST_LEN);
  const blocks = Math.max(1, Math.ceil(n / DEFLATE_BLOCK));
  for (let blk = 0; blk < blocks; blk++) {
    const s = blk * DEFLATE_BLOCK;
    const e = Math.min(n, s + DEFLATE_BLOCK);
    const isFinal = e === n;
    let litCost = fixedLitCost;
    let distCost = fixedDistCost;
    const lenCostByLen = new Float64Array(259);
    const distCostByDist = new Float64Array(32769);
    const recompute = () => {
      for (let L = 3; L <= 258; L++) lenCostByLen[L] = litCost[257 + LEN_CODE[L]] + LEN_EXTRA[LEN_CODE[L]];
      for (let d = 1; d <= 32768; d++) distCostByDist[d] = distCost[DIST_CODE[d]] + DIST_EXTRA[DIST_CODE[d]];
    };
    recompute();
    let best = null;
    for (let it = 0; it < DEFLATE_ITERATIONS; it++) {
      const r = parseBlock(data, s, e, bestLen, bestDist, nearLen, nearDist, litCost, lenCostByLen, distCostByDist, scratch);
      const { litFreq, distFreq } = tokenFreqs(r.toks, r.dists, r.nt);
      const litLengths = buildLengths(litFreq, 15);
      const distLengths = buildLengths(distFreq, 15);
      litCost = costsFromLengths(litLengths);
      distCost = costsFromLengths(distLengths);
      recompute();
      if (best === null || r.bits < best.bits) {
        best = {
          toks: r.toks.slice(0, r.nt),
          dists: r.dists.slice(0, r.nt),
          nt: r.nt,
          bits: r.bits,
          litLengths,
          distLengths,
        };
      }
    }
    const bwDyn = new BitWriter();
    encodeDynamicBlock(bwDyn, best.toks, best.dists, best.nt, best.litLengths, best.distLengths, isFinal);
    const dynBytes = bwDyn.bytes();
    const bwFix = new BitWriter();
    encodeFixedBlock(bwFix, best.toks, best.dists, best.nt, isFinal);
    const fixBytes = bwFix.bytes();
    if (dynBytes.length <= fixBytes.length) {
      encodeDynamicBlock(bw, best.toks, best.dists, best.nt, best.litLengths, best.distLengths, isFinal);
    } else {
      encodeFixedBlock(bw, best.toks, best.dists, best.nt, isFinal);
    }
  }
  bw.align();
  bw.out.push((adler >>> 24) & 0xff, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff);
  return Uint8Array.from(bw.out);
}

/* ------------------------------------------------------------------ */
/* Entry point: squeeze every screenshot in the input directory.       */
/* ------------------------------------------------------------------ */

/** Compress one screenshot's filtered data: best of the optimal deflate and zlib level 9. */
function compressFiltered(data) {
  const mine = deflateOptimal(data);
  const z9 = deflateSync(data, { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY });
  return mine.length <= z9.length ? mine : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
}

function squeezeOne(id) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  const outPath = join(outDir, 'image.png');
  mkdirSync(outDir, { recursive: true });
  try {
    const image = decodePng(new Uint8Array(readFileSync(inPath)));
    const winner = screen(image.rgba, image.width, image.height);
    const idat = compressFiltered(winner.data);
    writeFileSync(outPath, pngOfForm(image.width, image.height, winner.form, idat));
  } catch (err) {
    // Never leave an instance unanswered over one bad file: the input is
    // itself an exact PNG of the screenshot, so copy it through.
    copyFileSync(inPath, outPath);
  }
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  squeezeOne(id);
}
