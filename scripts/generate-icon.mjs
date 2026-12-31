#!/usr/bin/env node
/**
 * Generates Hushkey v1.0 ("Prism Vault") synchronized icon assets from `assets/icon-source.jpg`
 * with zero npm dependencies (uses Node built-ins + Windows .NET `System.Drawing` for JPEG decode):
 *
 *   1. `assets/hushkey.ico`       — Vista+ PNG-in-ICO with 7 sizes: 16, 24, 32, 48, 64, 128, 256 px
 *   2. `assets/icon-64.png`       — Compact 64x64 squircle PNG for HTML favicons & titlebar injection
 *   3. `native/src/icon_64.rgba`  — Exact 64x64x4 = 16384-byte raw RGBA embedded by `native/src/main.rs`
 *
 * Pipeline:
 *   - Linear-light separable Mitchell-Netravali (B=1/3, C=1/3) resampling preserves specular
 *     champagne-gold highlights and brushed obsidian-sapphire titanium without ringing halos.
 *   - 4x4 supersampled Apple Superellipse Squircle alpha mask (`|x|^5 + |y|^5 <= r^5`) with
 *     4% clean outer optical margin (`r = 0.92`) and subtle top-left specular inner chamfer rim.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const SIZES = [16, 24, 32, 48, 64, 128, 256];
const SUPERSAMPLE = 4;
const SQUIRCLE_MARGIN = 0.04; // 4% clean outer margin on each side
const SQUIRCLE_RADIUS = 1 - SQUIRCLE_MARGIN * 2; // 0.92 in [-1, 1] space
const SOURCE_CROP = 0.168; // Trims the pure black backdrop cleanly onto the anodized monolith bevel

// sRGB <-> Linear RGB lookup/conversion helpers
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_TO_LINEAR[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(lin) {
  const c = lin <= 0 ? 0 : lin >= 1 ? 1 : lin;
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(255, s * 255)));
}

function srgbTripleToLinear(r, g, b) {
  return [SRGB_TO_LINEAR[r], SRGB_TO_LINEAR[g], SRGB_TO_LINEAR[b]];
}

// Machined neutral titanium chamfer tint colors in linear RGB (zero blue/purple cast)
const [RIM_AMBIENT_R, RIM_AMBIENT_G, RIM_AMBIENT_B] = srgbTripleToLinear(182, 182, 188); // subtle neutral satin aluminum rim
const [RIM_SPEC_R, RIM_SPEC_G, RIM_SPEC_B] = srgbTripleToLinear(246, 246, 248); // crisp top-left titanium highlight
const [RIM_SHADE_R, RIM_SHADE_G, RIM_SHADE_B] = srgbTripleToLinear(8, 8, 10); // deep bottom-right bevel shadow

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, crcInput, crc]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Lossless RGBA PNG encoder with per-scanline adaptive filter selection (None/Sub/Up/Avg/Paeth)
 * so photographic 64x64 and 256x256 icon frames compress tightly.
 */
function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filter method 0
  ihdr[12] = 0; // non-interlaced

  const bpp = 4;
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  const candidates = [
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
  ];

  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    let bestFilter = 0;
    let bestScore = Infinity;

    for (let f = 0; f < 5; f++) {
      const out = candidates[f];
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const cur = rgba[rowStart + i];
        const a = i >= bpp ? rgba[rowStart + i - bpp] : 0;
        const b = y > 0 ? rgba[prevStart + i] : 0;
        const c = y > 0 && i >= bpp ? rgba[prevStart + i - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >>> 1;
        else if (f === 4) pred = paethPredictor(a, b, c);
        const diff = (cur - pred) & 0xff;
        out[i] = diff;
        score += diff < 128 ? diff : 256 - diff;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
      }
    }

    const dstOffset = y * (stride + 1);
    raw[dstOffset] = bestFilter;
    candidates[bestFilter].copy(raw, dstOffset + 1);
  }

  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Mitchell-Netravali cubic filter (B = 1/3, C = 1/3): crisp area downsampling
 * with minimal ringing around high-contrast metallic specular highlights.
 */
function mitchellWeight(x) {
  const ax = Math.abs(x);
  if (ax >= 2) return 0;
  const ax2 = ax * ax;
  const ax3 = ax2 * ax;
  if (ax < 1) {
    return (7 * ax3 - 12 * ax2 + 16 / 3) / 6;
  }
  return ((-7 / 3) * ax3 + 12 * ax2 - 20 * ax + 32 / 3) / 6;
}

/**
 * Decodes `assets/icon-source.jpg` to a linear-light RGB Float32Array via Windows .NET
 * `System.Drawing.Bitmap` (zero npm packages required).
 */
function decodeSourceToLinearRgb(imagePath) {
  if (!existsSync(imagePath)) {
    throw new Error(`Missing source icon artwork: ${imagePath}`);
  }
  if (process.platform !== "win32") {
    throw new Error("scripts/generate-icon.mjs currently requires Windows (.NET System.Drawing) to decode JPEG.");
  }

  const tmpPath = join(tmpdir(), `hushkey-icon-src-${process.pid}-${Date.now()}.raw`);
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = $env:HUSHKEY_ICON_SRC
$outPath = $env:HUSHKEY_ICON_TMP
$bmp = New-Object System.Drawing.Bitmap($srcPath)
try {
  $w = $bmp.Width
  $h = $bmp.Height
  $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $stride = [Math]::Abs($data.Stride)
    $rowLen = $w * 4
    $raw = New-Object byte[] ($stride * $h)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $raw, 0, $raw.Length)
    $fs = [System.IO.File]::Create($outPath)
    try {
      $hdr = New-Object byte[] 8
      [System.BitConverter]::GetBytes([int]$w).CopyTo($hdr, 0)
      [System.BitConverter]::GetBytes([int]$h).CopyTo($hdr, 4)
      $fs.Write($hdr, 0, 8)
      if ($stride -eq $rowLen) {
        $fs.Write($raw, 0, $raw.Length)
      } else {
        for ($y = 0; $y -lt $h; $y++) {
          $fs.Write($raw, $y * $stride, $rowLen)
        }
      }
    } finally {
      $fs.Dispose()
    }
  } finally {
    $bmp.UnlockBits($data)
  }
} finally {
  $bmp.Dispose()
}
`;

  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      env: { ...process.env, HUSHKEY_ICON_SRC: imagePath, HUSHKEY_ICON_TMP: tmpPath },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const buf = readFileSync(tmpPath);
    if (buf.length < 8) {
      throw new Error(`Decoded image header truncated (${buf.length} bytes)`);
    }
    const width = buf.readInt32LE(0);
    const height = buf.readInt32LE(4);
    const expected = 8 + width * height * 4;
    if (width <= 0 || height <= 0 || buf.length !== expected) {
      throw new Error(`Decoded image size mismatch: ${width}x${height} (${buf.length} != ${expected})`);
    }

    const linear = new Float32Array(width * height * 3);
    for (let i = 0, src = 8, dst = 0; i < width * height; i++, src += 4, dst += 3) {
      linear[dst] = SRGB_TO_LINEAR[buf[src + 2]]; // R (from BGRA)
      linear[dst + 1] = SRGB_TO_LINEAR[buf[src + 1]]; // G
      linear[dst + 2] = SRGB_TO_LINEAR[buf[src]]; // B
    }
    return { width, height, linear };
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
  }
}

/**
 * Separably resamples the cropped source image into a `size x size` linear RGB grid
 * mapped onto the squircle interior `[-SQUIRCLE_RADIUS, +SQUIRCLE_RADIUS]` using
 * Mitchell-Netravali filtering.
 */
function resampleArtworkLinear(src, size) {
  const { width: srcW, height: srcH, linear } = src;
  const cropX0 = srcW * SOURCE_CROP;
  const cropY0 = srcH * SOURCE_CROP;
  const cropW = srcW * (1 - 2 * SOURCE_CROP);
  const cropH = srcH * (1 - 2 * SOURCE_CROP);

  const scaleX = Math.max(1, cropW / (size * SQUIRCLE_RADIUS));
  const scaleY = Math.max(1, cropH / (size * SQUIRCLE_RADIUS));
  const supportX = 2 * scaleX;
  const supportY = 2 * scaleY;

  // Precompute horizontal taps per destination column
  const horiz = new Float32Array(size * srcH * 3);
  const xTaps = new Array(size);
  for (let dx = 0; dx < size; dx++) {
    const u = ((dx + 0.5) / size) * 2 - 1;
    const t = clamp01((u + SQUIRCLE_RADIUS) / (2 * SQUIRCLE_RADIUS));
    const center = cropX0 + t * cropW;
    const start = Math.floor(center - supportX);
    const end = Math.ceil(center + supportX);
    const indices = [];
    const weights = [];
    let wSum = 0;
    for (let sx = start; sx <= end; sx++) {
      const w = mitchellWeight((sx + 0.5 - center) / scaleX);
      if (w === 0) continue;
      const clampedX = sx < 0 ? 0 : sx >= srcW ? srcW - 1 : sx;
      indices.push(clampedX);
      weights.push(w);
      wSum += w;
    }
    const invSum = wSum > 0 ? 1 / wSum : 1;
    for (let k = 0; k < weights.length; k++) weights[k] *= invSum;
    xTaps[dx] = { indices, weights };
  }

  for (let sy = 0; sy < srcH; sy++) {
    const srcRow = sy * srcW * 3;
    const dstRow = sy * size * 3;
    for (let dx = 0; dx < size; dx++) {
      const { indices, weights } = xTaps[dx];
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < indices.length; k++) {
        const off = srcRow + indices[k] * 3;
        const w = weights[k];
        r += linear[off] * w;
        g += linear[off + 1] * w;
        b += linear[off + 2] * w;
      }
      const out = dstRow + dx * 3;
      horiz[out] = r < 0 ? 0 : r > 1 ? 1 : r;
      horiz[out + 1] = g < 0 ? 0 : g > 1 ? 1 : g;
      horiz[out + 2] = b < 0 ? 0 : b > 1 ? 1 : b;
    }
  }

  // Vertical pass into final `size x size` linear RGB buffer
  const out = new Float32Array(size * size * 3);
  for (let dy = 0; dy < size; dy++) {
    const v = ((dy + 0.5) / size) * 2 - 1;
    const t = clamp01((v + SQUIRCLE_RADIUS) / (2 * SQUIRCLE_RADIUS));
    const center = cropY0 + t * cropH;
    const start = Math.floor(center - supportY);
    const end = Math.ceil(center + supportY);
    const indices = [];
    const weights = [];
    let wSum = 0;
    for (let sy = start; sy <= end; sy++) {
      const w = mitchellWeight((sy + 0.5 - center) / scaleY);
      if (w === 0) continue;
      const clampedY = sy < 0 ? 0 : sy >= srcH ? srcH - 1 : sy;
      indices.push(clampedY);
      weights.push(w);
      wSum += w;
    }
    const invSum = wSum > 0 ? 1 / wSum : 1;
    for (let k = 0; k < weights.length; k++) weights[k] *= invSum;

    const dstRow = dy * size * 3;
    for (let dx = 0; dx < size; dx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < indices.length; k++) {
        const off = (indices[k] * size + dx) * 3;
        const w = weights[k];
        r += horiz[off] * w;
        g += horiz[off + 1] * w;
        b += horiz[off + 2] * w;
      }
      const dst = dstRow + dx * 3;
      out[dst] = r < 0 ? 0 : r > 1 ? 1 : r;
      out[dst + 1] = g < 0 ? 0 : g > 1 ? 1 : g;
      out[dst + 2] = b < 0 ? 0 : b > 1 ? 1 : b;
    }
  }
  return out;
}

/**
 * Applies a 4x4 supersampled Apple Superellipse Squircle mask (`|x|^5 + |y|^5 <= r^5`)
 * with 4% clean outer margin and a subtle machined top-left specular inner chamfer.
 */
function renderSquircleRgba(src, size) {
  const artwork = resampleArtworkLinear(src, size);
  const rgba = Buffer.alloc(size * size * 4);
  const totalSamples = SUPERSAMPLE * SUPERSAMPLE;
  const halfSize = size * 0.5;
  const rimThickness = Math.max(1.0, size * 0.018);

  let out = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const artIdx = (y * size + x) * 3;
      const baseR = artwork[artIdx];
      const baseG = artwork[artIdx + 1];
      const baseB = artwork[artIdx + 2];

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        const v = ((y + (sy + 0.5) / SUPERSAMPLE) / size) * 2 - 1;
        const av = Math.abs(v);
        const av5 = av * av * av * av * av;

        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const u = ((x + (sx + 0.5) / SUPERSAMPLE) / size) * 2 - 1;
          const au = Math.abs(u);
          const p5 = au * au * au * au * au + av5;
          const p = Math.pow(p5, 0.2);

          let grad = 1;
          let nx = 0;
          let ny = 0;
          if (p > 1e-7) {
            const ru = au / p;
            const rv = av / p;
            const gu = ru * ru * ru * ru * (u < 0 ? -1 : 1);
            const gv = rv * rv * rv * rv * (v < 0 ? -1 : 1);
            grad = Math.hypot(gu, gv);
            nx = gu / grad;
            ny = gv / grad;
          }

          const sdfPx = ((p - SQUIRCLE_RADIUS) / grad) * halfSize;
          const cov = clamp01(0.5 - sdfPx * SUPERSAMPLE);
          if (cov <= 0) continue;

          let r = baseR;
          let g = baseG;
          let b = baseB;

          const inwardPx = Math.max(0, -sdfPx);
          if (inwardPx < rimThickness) {
            const rimProfile = 1 - inwardPx / rimThickness;
            const rimSmooth = rimProfile * rimProfile * (3 - 2 * rimProfile);
            const ndotl = nx * -0.70710678 + ny * -0.70710678;

            const ambientAlpha = 0.14 * rimSmooth;
            r += (RIM_AMBIENT_R - r) * ambientAlpha;
            g += (RIM_AMBIENT_G - g) * ambientAlpha;
            b += (RIM_AMBIENT_B - b) * ambientAlpha;

            if (ndotl > 0) {
              const specAlpha = 0.36 * rimSmooth * Math.pow(ndotl, 1.35);
              r += (RIM_SPEC_R - r) * specAlpha;
              g += (RIM_SPEC_G - g) * specAlpha;
              b += (RIM_SPEC_B - b) * specAlpha;
            } else if (ndotl < 0) {
              const shadeAlpha = 0.22 * rimSmooth * -ndotl;
              r += (RIM_SHADE_R - r) * shadeAlpha;
              g += (RIM_SHADE_G - g) * shadeAlpha;
              b += (RIM_SHADE_B - b) * shadeAlpha;
            }
          }

          sumR += r * cov;
          sumG += g * cov;
          sumB += b * cov;
          sumA += cov;
        }
      }

      if (sumA > 0) {
        rgba[out] = linearToSrgbByte(sumR / sumA);
        rgba[out + 1] = linearToSrgbByte(sumG / sumA);
        rgba[out + 2] = linearToSrgbByte(sumB / sumA);
        rgba[out + 3] = Math.round(clamp01(sumA / totalSamples) * 255);
      } else {
        rgba[out] = 0;
        rgba[out + 1] = 0;
        rgba[out + 2] = 0;
        rgba[out + 3] = 0;
      }
      out += 4;
    }
  }
  return rgba;
}

function encodeIco(frames) {
  const headerSize = 6;
  const entrySize = 16;
  const header = Buffer.alloc(headerSize + entrySize * frames.length);
  header.writeUInt16LE(0, 0); // idReserved
  header.writeUInt16LE(1, 2); // idType (1 = ICO)
  header.writeUInt16LE(frames.length, 4); // idCount

  let offset = header.length;
  for (let i = 0; i < frames.length; i++) {
    const { size, png } = frames[i];
    const base = headerSize + i * entrySize;
    header[base] = size >= 256 ? 0 : size; // bWidth (0 means 256)
    header[base + 1] = size >= 256 ? 0 : size; // bHeight (0 means 256)
    header[base + 2] = 0; // bColorCount
    header[base + 3] = 0; // bReserved
    header.writeUInt16LE(1, base + 4); // wPlanes
    header.writeUInt16LE(32, base + 6); // wBitCount
    header.writeUInt32LE(png.length, base + 8); // dwBytesInRes
    header.writeUInt32LE(offset, base + 12); // dwImageOffset
    offset += png.length;
  }

  return Buffer.concat([header, ...frames.map((f) => f.png)]);
}

const repoRoot = resolve(import.meta.dirname, "..");
const srcPath = resolve(repoRoot, "assets", "icon-source.jpg");
const icoPath = resolve(repoRoot, "assets", "hushkey.ico");
const png64Path = resolve(repoRoot, "assets", "icon-64.png");
const rgba64Path = resolve(repoRoot, "native", "src", "icon_64.rgba");

const src = decodeSourceToLinearRgb(srcPath);
const frames = [];
let rgba64 = null;
let png64 = null;

for (const size of SIZES) {
  const rgba = renderSquircleRgba(src, size);
  const png = encodePngRgba(size, size, rgba);
  frames.push({ size, png });
  if (size === 64) {
    rgba64 = rgba;
    png64 = png;
  }
}

const ico = encodeIco(frames);

mkdirSync(dirname(icoPath), { recursive: true });
mkdirSync(dirname(png64Path), { recursive: true });
mkdirSync(dirname(rgba64Path), { recursive: true });

writeFileSync(icoPath, ico);
writeFileSync(png64Path, png64);
writeFileSync(rgba64Path, rgba64);

console.log(
  `Generated Prism Vault icons from ${src.width}x${src.height} source:\n` +
    `  ${icoPath} (${SIZES.join(", ")}px, ${ico.length} bytes)\n` +
    `  ${png64Path} (64x64 PNG, ${png64.length} bytes)\n` +
    `  ${rgba64Path} (64x64 RGBA, ${rgba64.length} bytes)`,
);
