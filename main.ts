// png-squeeze-01-run-20261127 — lossless PNG compressor (Node 22, pure stdlib).
//
// Pipeline: decode the stored RGBA PNG -> analyse (unique colours, grey, opacity)
// -> try every lossless form (palette by count / by luminance, grey / grey+alpha,
// RGB / RGBA, tRNS key when possible) x every filter strategy (fixed 0-4, minsum,
// pairs, per-row brute force weighed by zlib) -> screen each candidate with zlib
// level 6, keep the smallest -> re-compress the winner with the smallest of
// zlib level 6, zlib level 9 (default and filtered strategies) and this entry's
// own optimal-parse DEFLATE (lazy matching with hash chains, cost-aware match
// choice, block splitting with per-block dynamic Huffman) -> write
// IHDR/PLTE/tRNS/IDAT/IEND.
//
// Deterministic: no clock, no randomness, fixed work budget only.
// Filter/CRC helpers follow the kit's own png.mjs (make.fun, MIT) and the screen
// follows the kit's scale.mjs (make.fun, MIT); the selection and the final
// compression are this entry's own.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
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
  d[8] = 8; d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode any accepted PNG (bit depth 8, non-interlaced) to RGBA. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key !== -1 && samples[s] === (key >>> 16) && samples[s + 1] === ((key >>> 8) & 0xff) && samples[s + 2] === (key & 0xff) ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = key !== -1 && samples[i] === key ? 0 : 255;
    }
  } else if (colourType === 3) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = palette[idx]; rgba[d + 1] = palette[idx + 1]; rgba[d + 2] = palette[idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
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
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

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
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function screen(rgba, width, height) {
  let best = null, spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- optimal-parse DEFLATE (zopfli-style, fixed work)
// Lazy matching over hash chains; a match is taken only when it beats emitting
// the covered bytes as literals, where a literal's cost comes from the raw
// data's byte frequencies (not the parse's own token frequencies, which would
// trap the parse into avoiding literals). Each block gets its own dynamic
// Huffman code (length-limited to 15 by package-merge); a fixed-Huffman block
// is used when it is smaller. One parse, no iteration, no clock.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  let lo = 0, hi = LEN_BASE.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return [257 + lo, LEN_EXTRA[lo], len - LEN_BASE[lo]];
}
function distCodeOf(dist) {
  let lo = 0, hi = DIST_BASE.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return [lo, DIST_EXTRA[lo], dist - DIST_BASE[lo]];
}

function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const lists = [];
  lists[0] = syms.map((s) => ({ w: freqs[s], syms: [s] }));
  for (let i = 1; i < maxLen; i++) {
    const prev = lists[i - 1];
    const packaged = [];
    for (let j = 0; j + 1 < prev.length; j += 2) {
      packaged.push({ w: prev[j].w + prev[j + 1].w, syms: prev[j].syms.concat(prev[j + 1].syms) });
    }
    if (prev.length % 2 === 1) packaged.push(prev[prev.length - 1]);
    const base = lists[0];
    const merged = [];
    let a = 0, b = 0;
    while (a < packaged.length && b < base.length) {
      if (packaged[a].w <= base[b].w) merged.push(packaged[a++]);
      else merged.push(base[b++]);
    }
    while (a < packaged.length) merged.push(packaged[a++]);
    while (b < base.length) merged.push(base[b++]);
    lists[i] = merged;
  }
  const last = lists[maxLen - 1];
  const take = Math.min(2 * syms.length - 2, last.length);
  for (let i = 0; i < take; i++) {
    for (const s of last[i].syms) lengths[s]++;
  }
  return lengths;
}

function codesFromLengths(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Array(lengths.length).fill(0);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len === 0) continue;
    const c = nextCode[len]++;
    let r = 0;
    for (let i = 0; i < len; i++) r = (r << 1) | ((c >> i) & 1);
    codes[s] = r;
  }
  return codes;
}

class BitWriter {
  constructor() { this.out = []; this.bitBuf = 0; this.bitCnt = 0; }
  writeBits(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.out.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) { this.writeBits(code, len); }
  align() {
    if (this.bitCnt > 0) { this.out.push(this.bitBuf & 0xff); this.bitBuf = 0; this.bitCnt = 0; }
  }
  bytes() { return Uint8Array.from(this.out); }
}

const OPT_HASH_BITS = 15;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_HASH_MASK = OPT_HASH_SIZE - 1;
const OPT_MAX_CHAIN = 128;
const OPT_WINDOW = 32768;
const OPT_MAX_MATCH = 258;
const OPT_BLOCK = 100000;

class OptMatcher {
  constructor(data) {
    this.d = data;
    this.head = new Int32Array(OPT_HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.lastPos = -2; this.lastLen = 0; this.lastDist = 0;
  }
  hashAt(pos) {
    const d = this.d;
    return (((d[pos] << 10) ^ (d[pos + 1] << 5) ^ d[pos + 2]) & OPT_HASH_MASK);
  }
  insert(pos) {
    if (pos + 2 >= this.d.length) return;
    const h = this.hashAt(pos);
    this.prev[pos] = this.head[h];
    this.head[h] = pos;
  }
  find(pos, blockEnd) {
    const d = this.d;
    const maxLen = Math.min(OPT_MAX_MATCH, blockEnd - pos);
    if (maxLen < 3) return { len: 0, dist: 0 };
    let bestLen = 0, bestDist = 0;
    if (pos === this.lastPos + 1 && this.lastLen >= 4) {
      bestLen = Math.min(this.lastLen - 1, maxLen);
      bestDist = this.lastDist;
      while (bestLen < maxLen && d[pos + bestLen] === d[pos - bestDist + bestLen]) bestLen++;
      if (bestLen >= maxLen) {
        this.lastPos = pos; this.lastLen = bestLen; this.lastDist = bestDist;
        return { len: bestLen, dist: bestDist };
      }
    }
    const h = this.hashAt(pos);
    let cand = this.head[h];
    let chain = 0;
    const limit = Math.max(0, pos - OPT_WINDOW);
    while (cand >= limit && cand < pos && chain < OPT_MAX_CHAIN) {
      if (bestLen < maxLen && d[cand + bestLen] !== d[pos + bestLen]) { cand = this.prev[cand]; chain++; continue; }
      let len = 0;
      while (len < maxLen && d[cand + len] === d[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = pos - cand;
        if (len >= OPT_MAX_MATCH) break;
      }
      cand = this.prev[cand];
      chain++;
    }
    this.lastPos = pos; this.lastLen = bestLen; this.lastDist = bestDist;
    return { len: bestLen, dist: bestDist };
  }
}

const OPT_FIXED_LITLEN = (() => {
  const l = new Array(288).fill(8);
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  return l;
})();
const OPT_FIXED_DIST = new Array(30).fill(5);
const OPT_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function optParseBlock(m, data, start, end, litLen, distLen, litCostData) {
  const tokens = [];
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  const litCost = (c) => litCostData[c];
  const matchCost = (len, dist) => {
    const [lc, le] = lenCodeOf(len);
    const [dc, de] = distCodeOf(dist);
    return litLen[lc] + le + distLen[dc] + de;
  };
  const literalRunCost = (pos, len) => {
    let s = 0;
    for (let k = 0; k < len; k++) s += litCost(data[pos + k]);
    return s;
  };
  let pos = start;
  let pending = null;
  while (pos < end) {
    let cur;
    if (pending !== null && pending.pos === pos) { cur = pending; pending = null; }
    else cur = m.find(pos, end);
    m.insert(pos);
    if (cur.len >= 3 && cur.len < 258 && pos + 1 < end) {
      const nxt = m.find(pos + 1, end);
      if (nxt.len >= 3) {
        const costNow = matchCost(cur.len, cur.dist);
        const costDefer = litCost(data[pos]) + matchCost(nxt.len, nxt.dist);
        if (costDefer < costNow) {
          pending = { pos: pos + 1, len: nxt.len, dist: nxt.dist };
          tokens.push({ lit: data[pos] });
          litFreq[data[pos]]++;
          pos++;
          continue;
        }
      }
    }
    if (cur.len >= 3 && matchCost(cur.len, cur.dist) < literalRunCost(pos, cur.len)) {
      tokens.push({ len: cur.len, dist: cur.dist });
      const [lc] = lenCodeOf(cur.len);
      const [dc] = distCodeOf(cur.dist);
      litFreq[lc]++; distFreq[dc]++;
      for (let k = 1; k < cur.len; k++) m.insert(pos + k);
      pos += cur.len;
    } else {
      tokens.push({ lit: data[pos] });
      litFreq[data[pos]]++;
      pos++;
    }
  }
  return { tokens, litFreq, distFreq };
}

function optRleLengths(lengths) {
  const syms = []; const extras = [];
  const n = lengths.length;
  let i = 0;
  while (i < n) {
    const v = lengths[i];
    let run = 1;
    while (i + run < n && lengths[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); syms.push(18); extras.push(take - 11); r -= take; }
      if (r >= 3) { syms.push(17); extras.push(r - 3); r = 0; }
      while (r > 0) { syms.push(0); extras.push(0); r--; }
    } else {
      syms.push(v); extras.push(0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); syms.push(16); extras.push(take - 3); r -= take; }
      while (r > 0) { syms.push(v); extras.push(0); r--; }
    }
    i += run;
  }
  return { syms, extras };
}

function deflateOptimal(data) {
  const byteFreq = new Array(256).fill(0);
  for (let i = 0; i < data.length; i++) byteFreq[data[i]]++;
  const litCostData = new Array(256);
  for (let b = 0; b < 256; b++) {
    const p = (byteFreq[b] + 1) / (data.length + 256);
    let c = -Math.log2(p);
    if (c < 0.5) c = 0.5;
    if (c > 12) c = 12;
    litCostData[b] = c;
  }
  const m = new OptMatcher(data);
  const w = new BitWriter();
  const n = data.length;
  let blockStart = 0;
  while (blockStart < n || n === 0) {
    const blockEnd = Math.min(n, blockStart + OPT_BLOCK);
    const isLast = blockEnd >= n;
    const parsed = optParseBlock(m, data, blockStart, blockEnd, OPT_FIXED_LITLEN, OPT_FIXED_DIST, litCostData);
    const litFreq = parsed.litFreq.slice(); litFreq[256]++;
    const distFreq = parsed.distFreq.slice();
    if (distFreq.every((x) => x === 0)) distFreq[0] = 1;
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const tokens = parsed.tokens;

    let fixedBits = 0;
    for (const t of tokens) {
      if (t.lit !== undefined) fixedBits += OPT_FIXED_LITLEN[t.lit];
      else {
        const [lc, le] = lenCodeOf(t.len);
        const [dc, de] = distCodeOf(t.dist);
        fixedBits += OPT_FIXED_LITLEN[lc] + le + OPT_FIXED_DIST[dc] + de;
      }
    }
    fixedBits += OPT_FIXED_LITLEN[256];
    let hlit = 288; while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30; while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const allLens = litLen.slice(0, hlit).concat(distLen.slice(0, hdist));
    const { syms, extras } = optRleLengths(allLens);
    const clFreq = new Array(19).fill(0);
    for (const s of syms) clFreq[s]++;
    let distinct = clFreq.reduce((a, x) => a + (x > 0 ? 1 : 0), 0);
    if (distinct < 4) { for (let s = 0; s < 19 && distinct < 4; s++) if (clFreq[s] === 0) { clFreq[s] = 1; distinct++; } }
    const clLen = huffmanLengths(clFreq, 7);
    let hclen = 19; while (hclen > 4 && clLen[OPT_CL_ORDER[hclen - 1]] === 0) hclen--;
    let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
    const clExtraBits = { 16: 2, 17: 3, 18: 7 };
    for (let i = 0; i < syms.length; i++) dynBits += clLen[syms[i]] + (clExtraBits[syms[i]] ?? 0);
    for (const t of tokens) {
      if (t.lit !== undefined) dynBits += litLen[t.lit];
      else {
        const [lc, le] = lenCodeOf(t.len);
        const [dc, de] = distCodeOf(t.dist);
        dynBits += litLen[lc] + le + distLen[dc] + de;
      }
    }
    dynBits += litLen[256];

    if (fixedBits + 3 <= dynBits) {
      const litCodes = codesFromLengths(OPT_FIXED_LITLEN);
      const distCodes = codesFromLengths(OPT_FIXED_DIST);
      w.writeBits(isLast ? 1 : 0, 1);
      w.writeBits(1, 2);
      for (const t of tokens) {
        if (t.lit !== undefined) w.writeCode(litCodes[t.lit], OPT_FIXED_LITLEN[t.lit]);
        else {
          const [lc, le, lv] = lenCodeOf(t.len);
          const [dc, de, dv] = distCodeOf(t.dist);
          w.writeCode(litCodes[lc], OPT_FIXED_LITLEN[lc]);
          if (le > 0) w.writeBits(lv, le);
          w.writeCode(distCodes[dc], OPT_FIXED_DIST[dc]);
          if (de > 0) w.writeBits(dv, de);
        }
      }
      w.writeCode(litCodes[256], OPT_FIXED_LITLEN[256]);
    } else {
      const litCodes = codesFromLengths(litLen);
      const distCodes = codesFromLengths(distLen);
      const clCodes = codesFromLengths(clLen);
      w.writeBits(isLast ? 1 : 0, 1);
      w.writeBits(2, 2);
      w.writeBits(hlit - 257, 5);
      w.writeBits(hdist - 1, 5);
      w.writeBits(hclen - 4, 4);
      for (let i = 0; i < hclen; i++) w.writeBits(clLen[OPT_CL_ORDER[i]], 3);
      for (let i = 0; i < syms.length; i++) {
        const s = syms[i];
        w.writeCode(clCodes[s], clLen[s]);
        if (s === 16) w.writeBits(extras[i], 2);
        else if (s === 17) w.writeBits(extras[i], 3);
        else if (s === 18) w.writeBits(extras[i], 7);
      }
      for (const t of tokens) {
        if (t.lit !== undefined) w.writeCode(litCodes[t.lit], litLen[t.lit]);
        else {
          const [lc, le, lv] = lenCodeOf(t.len);
          const [dc, de, dv] = distCodeOf(t.dist);
          w.writeCode(litCodes[lc], litLen[lc]);
          if (le > 0) w.writeBits(lv, le);
          w.writeCode(distCodes[dc], distLen[dc]);
          if (de > 0) w.writeBits(dv, de);
        }
      }
      w.writeCode(litCodes[256], litLen[256]);
    }
    blockStart = blockEnd;
    if (n === 0) break;
  }
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { form, data } = screen(rgba, width, height);
  // Final compression of the winning filtered data: the smallest of zlib
  // level 6, zlib level 9 (default and filtered strategies) and the entry's
  // own optimal-parse DEFLATE.
  let best = null;
  for (const opts of [
    { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    const z = deflateSync(data, opts);
    if (best === null || z.length < best.length) best = z;
  }
  const opt = deflateOptimal(data);
  if (opt.length < best.length) best = opt;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(width, height, form, new Uint8Array(best)));
}
