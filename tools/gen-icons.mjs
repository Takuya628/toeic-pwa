// Zero-dependency PNG icon generator (mirrors icons/icon.svg).
// Usage: node tools/gen-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const BG = [0x33, 0x55, 0xff];
const FG = [0xff, 0xff, 0xff];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// Coverage of the white foreground at a point in 512-space.
function fg(x, y) {
  const ring = (cx, cy) => Math.abs(Math.hypot(x - cx, y - cy) - 52) <= 9;
  const disc = (cx, cy) => Math.hypot(x - cx, y - cy) <= 62;
  return ring(186, 186) || ring(326, 326) || ring(186, 326) || disc(326, 186);
}

function render(size, rounded) {
  const SS = 4;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const r = 96;
  for (let py = 0; py < size; py++) {
    raw[py * (size * 4 + 1)] = 0;
    for (let px = 0; px < size; px++) {
      let a = 0, f = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const x = ((px + (sx + 0.5) / SS) / size) * 512;
        const y = ((py + (sy + 0.5) / SS) / size) * 512;
        let inside = true;
        if (rounded) {
          const cx = Math.min(Math.max(x, r), 512 - r);
          const cy = Math.min(Math.max(y, r), 512 - r);
          inside = Math.hypot(x - cx, y - cy) <= r;
        }
        if (!inside) continue;
        a++;
        if (fg(x, y)) f++;
      }
      const n = SS * SS;
      const o = py * (size * 4 + 1) + 1 + px * 4;
      const t = a ? f / a : 0;
      for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] * (1 - t) + FG[c] * t);
      raw[o + 3] = Math.round((a / n) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = new URL('../icons/', import.meta.url);
// Full-bleed squares: iOS / Android apply their own mask (also maskable-safe).
writeFileSync(new URL('icon-192.png', out), render(192, false));
writeFileSync(new URL('icon-512.png', out), render(512, false));
writeFileSync(new URL('apple-touch-icon.png', out), render(180, false));
console.log('icons written');
