/**
 * A PNG encoder in about sixty lines, so the demo fixtures can have real images
 * without a dependency, a download, or a licence to worry about.
 *
 * Why not ship a folder of stock photos: they would be the largest thing in the
 * repository, they would travel in every zip, and somebody would eventually ask
 * where they came from. Why not fetch them at seed time: a seed script that needs
 * the internet fails on the one machine that has no internet.
 *
 * So the images are generated. Each is a real PNG — a browser opens it, the
 * upload filter accepts it, the whole storage path is exercised — and each is a
 * different colour, which is the property that actually matters: three avatars in
 * a stack have to be visibly three people, not one grey circle repeated.
 *
 * Deterministic. The same seed produces the same picture on every machine, so a
 * screenshot taken here matches one taken by whoever unzipped the build.
 */
import zlib from 'node:zlib';

const crc32 = (buf) => {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
};

const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

/**
 * Two colours and a diagonal blend between them.
 *
 * A flat fill would do the job, but a gradient makes a thumbnail look like a
 * photograph rather than a placeholder at the size these are actually rendered —
 * and it costs three lines of arithmetic.
 */
export const makePng = (width, height, from, to) => {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let p = 0;

  for (let y = 0; y < height; y += 1) {
    raw[p] = 0; // filter byte: none
    p += 1;
    for (let x = 0; x < width; x += 1) {
      // Diagonal position, 0 at the top-left corner and 1 at the bottom-right.
      const t = (x / width + y / height) / 2;
      raw[p] = Math.round(from[0] + (to[0] - from[0]) * t);
      raw[p + 1] = Math.round(from[1] + (to[1] - from[1]) * t);
      raw[p + 2] = Math.round(from[2] + (to[2] - from[2]) * t);
      p += 3;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  // 10, 11, 12 stay zero: deflate, adaptive filtering, no interlace.

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/**
 * A palette that stays distinguishable.
 *
 * Picked by hand rather than generated from a hue wheel, because evenly spaced
 * hues include several that read as the same colour at avatar size, and two of
 * them are indistinguishable to the commonest form of colour blindness. These
 * six are not.
 */
const PALETTE = [
  [[0x4f, 0x3f, 0xc4], [0x8b, 0x7a, 0xf5]], // indigo
  [[0x0e, 0x7a, 0x5f], [0x4c, 0xc0, 0x9a]], // teal
  [[0xb3, 0x28, 0x44], [0xf0, 0x72, 0x8a]], // rose
  [[0x9a, 0x5b, 0x06], [0xe8, 0xa8, 0x3c]], // amber
  [[0x2c, 0x5a, 0xa8], [0x74, 0xa6, 0xf0]], // blue
  [[0x5c, 0x3d, 0x8a], [0xa8, 0x84, 0xd8]], // violet
];

/** A square, for an avatar. */
export const avatarPng = (index) => {
  const [from, to] = PALETTE[index % PALETTE.length];
  return makePng(256, 256, from, to);
};

/** Landscape, for a post or a story — the shape those screens actually render. */
export const photoPng = (index, { tall = false } = {}) => {
  const [from, to] = PALETTE[(index + 2) % PALETTE.length];
  return tall ? makePng(720, 1280, to, from) : makePng(1080, 720, from, to);
};
