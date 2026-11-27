// PNG lossless compressor for Make.fun png-squeeze-01-run-20261127.
// Node stdlib only. Reads /input/<id>/image.png (1280x720 RGBA 8-bit stored
// PNG), writes a smaller lossless PNG to /output/<id>/image.png.
// Strategy: colour-type reduction per instance (palette / grey / RGB / RGBA),
// per-row filter choice (min-sum heuristic vs fixed Paeth/Sub/Up, smallest
// deflate wins), zlib level 9. Deterministic: no clock, no env-based variation.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---- CRC-32 (PNG polynomial 0xEDB88320) ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---- PNG decode (input is stored type-6, but unfilter generically) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504E47 || buf.readUInt32BE(4) !== 0x0D0A1A0A) {
    throw new Error('bad PNG signature');
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (colorType !== 6 || bitDepth !== 8) throw new Error('expected type 6 bit depth 8 input');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const rgba = Buffer.alloc(W * H * 4);
  let prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < H; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? out[x - 4] : 0;
      const b = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xFF;
      else if (f === 2) v = (v + b) & 0xFF;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xFF;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xFF;
      out[x] = v;
    }
    prev = Buffer.from(out);
  }
  return rgba;
}

// ---- Filter one row (raw bytes, bpp) against prev row, filter type f ----
function filterRow(raw, prev, bpp, f, out) {
  const n = raw.length;
  if (f === 0) {
    raw.copy(out);
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? raw[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = a;
    else if (f === 2) pred = b;
    else if (f === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[x] = (raw[x] - pred) & 0xFF;
  }
}
function sumAbs(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v > 127 ? 256 - v : v;
  }
  return s;
}

// Build filtered scanlines for a set of raw rows under one filter strategy.
// strategy: 'minsum' (best of 0-4 per row by sum |signed|) or 'paeth' (all 4).
function buildFiltered(rows, bpp, strategy) {
  const rowLen = W * bpp;
  const out = Buffer.alloc(H * (rowLen + 1));
  const prev = Buffer.alloc(rowLen);
  const scratch = Buffer.alloc(rowLen);
  for (let y = 0; y < H; y++) {
    const raw = rows[y];
    const dst = out.subarray(y * (rowLen + 1), (y + 1) * (rowLen + 1));
    const fixed = strategy === 'paeth' ? 4 : strategy === 'sub' ? 1 : strategy === 'up' ? 2 : -1;
    if (fixed >= 0) {
      dst[0] = fixed;
      filterRow(raw, prev, bpp, fixed, dst.subarray(1));
    } else {
      let bestF = 0;
      let bestSum = Infinity;
      let bestBuf = null;
      const tmp = Buffer.alloc(rowLen);
      for (let f = 0; f <= 4; f++) {
        filterRow(raw, prev, bpp, f, tmp);
        const s = sumAbs(tmp);
        if (s < bestSum) {
          bestSum = s;
          bestF = f;
          bestBuf = Buffer.from(tmp);
        }
      }
      dst[0] = bestF;
      bestBuf.copy(dst.subarray(1));
    }
    prev.set(raw);
    void scratch;
  }
  return out;
}

// ---- Encode one instance ----
// Try every plausible representation (palette when <=256 colours, plus the
// natural grey/RGB/RGBA one) and every filter/zlib combo, keep the smallest
// complete PNG. Palette indices destroy spatial correlation on smooth
// gradients, so palette must earn its place against the natural form.
function encodePng(rgba) {
  const n = W * H;
  // Analyse: distinct colours, grey?, opaque?
  const distinct = new Map();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (distinct.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!distinct.has(key)) distinct.set(key, distinct.size);
    }
  }
  const usePalette = distinct.size <= 256;

  // Natural (non-palette) representation.
  let natType, natBpp;
  if (allGrey) { natType = allOpaque ? 0 : 4; natBpp = allOpaque ? 1 : 2; }
  else if (allOpaque) { natType = 2; natBpp = 3; }
  else { natType = 6; natBpp = 4; }

  function makeRows(colorType, bpp) {
    const rows = new Array(H);
    for (let y = 0; y < H; y++) {
      const row = Buffer.alloc(W * bpp);
      for (let x = 0; x < W; x++) {
        const s = (y * W + x) * 4;
        const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2], a = rgba[s + 3];
        const d = x * bpp;
        if (colorType === 3) {
          const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
          row[d] = distinct.get(key);
        } else if (colorType === 0) {
          row[d] = r;
        } else if (colorType === 4) {
          row[d] = r; row[d + 1] = a;
        } else if (colorType === 2) {
          row[d] = r; row[d + 1] = g; row[d + 2] = b;
        } else {
          row[d] = r; row[d + 1] = g; row[d + 2] = b; row[d + 3] = a;
        }
      }
      rows[y] = row;
    }
    return rows;
  }

  const reps = [];
  if (usePalette) {
    const entries = [...distinct.keys()].sort((x, y) => distinct.get(x) - distinct.get(y));
    const rgb = Buffer.alloc(entries.length * 3);
    const alpha = Buffer.alloc(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const k = entries[i];
      rgb[i * 3] = (k >>> 24) & 0xFF;
      rgb[i * 3 + 1] = (k >>> 16) & 0xFF;
      rgb[i * 3 + 2] = (k >>> 8) & 0xFF;
      alpha[i] = k & 0xFF;
    }
    let tLen = alpha.length;
    while (tLen > 0 && alpha[tLen - 1] === 255) tLen--;
    reps.push({ colorType: 3, bpp: 1, rows: makeRows(3, 1), plte: rgb, trns: tLen > 0 ? alpha.subarray(0, tLen) : null });
  }
  reps.push({ colorType: natType, bpp: natBpp, rows: makeRows(natType, natBpp), plte: null, trns: null });

  function assemble(rep, idat) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0);
    ihdr.writeUInt32BE(H, 4);
    ihdr[8] = 8; ihdr[9] = rep.colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const parts = [Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr)];
    if (rep.plte) parts.push(chunk('PLTE', rep.plte));
    if (rep.trns) parts.push(chunk('tRNS', rep.trns));
    parts.push(chunk('IDAT', idat));
    parts.push(chunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(parts);
  }

  // (filter strategy, zlib strategy) combos; filtered data cached per rep.
  // Fixed Sub beats adaptive min-sum on these screenshots (smooth horizontal
  // runs), so it competes alongside Paeth, Up and the min-sum adaptive set.
  const combos = [
    ['minsum', zlibConstants.Z_DEFAULT_STRATEGY],
    ['minsum', zlibConstants.Z_FILTERED],
    ['paeth', zlibConstants.Z_DEFAULT_STRATEGY],
    ['paeth', zlibConstants.Z_FILTERED],
    ['sub', zlibConstants.Z_DEFAULT_STRATEGY],
    ['up', zlibConstants.Z_DEFAULT_STRATEGY],
  ];
  let best = null;
  for (const rep of reps) {
    const cache = new Map();
    for (const [fstrat, zstrat] of combos) {
      if (!cache.has(fstrat)) cache.set(fstrat, buildFiltered(rep.rows, rep.bpp, fstrat));
      const comp = deflateSync(cache.get(fstrat), { level: 9, strategy: zstrat });
      const png = assemble(rep, comp);
      if (!best || png.length < best.length) best = png;
    }
  }
  return best;
}

function main() {
  const ids = readdirSync(INPUT_DIR).sort().filter((id) => id.startsWith('i'));
  for (const id of ids) {
    const rgba = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
    const png = encodePng(rgba);
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
  }
}
main();
