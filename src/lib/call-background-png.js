'use strict';

const zlib = require('node:zlib');

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024;
const MAX_BACKGROUND_EDGE = 2048;
const NOT_PNG = 'call background must be a PNG';
const NO_PICTURE = 'call background PNG has no complete picture in it';
const SAMPLES = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function header(bytes) {
  const valid = bytes.length >= 33
    && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    && bytes.readUInt32BE(8) === 13
    && bytes.subarray(12, 16).toString('ascii') === 'IHDR';
  if (!valid) return null;
  return {
    width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
    depth: bytes[24], color: bytes[25], compression: bytes[26], filter: bytes[27], interlace: bytes[28],
  };
}

function chunks(bytes) {
  const data = [];
  let palette = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return null;
    const typeAndData = bytes.subarray(offset + 4, offset + 8 + length);
    if (zlib.crc32(typeAndData) !== bytes.readUInt32BE(end - 4)) return null;
    const type = typeAndData.subarray(0, 4).toString('ascii');
    if (type === 'IEND') return data.length ? { data: Buffer.concat(data), palette } : null;
    if (type === 'PLTE' && !data.length) palette = true;
    if (type === 'IDAT') data.push(typeAndData.subarray(4));
    offset = end;
  }
  return null;
}

function rows({ width, height, depth, color, interlace }) {
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]];
  const list = [];
  for (const [x, y, stepX, stepY] of passes) {
    const passWidth = width > x ? Math.ceil((width - x) / stepX) : 0;
    const passHeight = height > y ? Math.ceil((height - y) / stepY) : 0;
    if (passWidth === 0) continue;
    const length = 1 + Math.ceil((passWidth * SAMPLES[color] * depth) / 8);
    for (let row = 0; row < passHeight; row++) list.push(length);
  }
  return list;
}

function pictureError(bytes, image) {
  if (!DEPTHS[image.color]?.includes(image.depth) || image.compression !== 0 || image.filter !== 0 || image.interlace > 1) return NOT_PNG;
  const found = chunks(bytes);
  if (!found || (image.color === 3 && !found.palette)) return NO_PICTURE;
  const lengths = rows(image);
  const expected = lengths.reduce((sum, length) => sum + length, 0);
  let pixels;
  try { pixels = zlib.inflateSync(found.data, { maxOutputLength: expected }); }
  catch { return NO_PICTURE; }
  if (pixels.length !== expected) return NO_PICTURE;
  let offset = 0;
  for (const length of lengths) {
    if (pixels[offset] > 4) return NO_PICTURE;
    offset += length;
  }
  return null;
}

function callBackgroundPngError(bytes) {
  if (!Buffer.isBuffer(bytes)) return NOT_PNG;
  if (bytes.length > MAX_BACKGROUND_BYTES) return 'call background must not exceed 8MB';
  const image = header(bytes);
  if (!image) return NOT_PNG;
  if (image.width < 1 || image.height < 1 || image.width > MAX_BACKGROUND_EDGE || image.height > MAX_BACKGROUND_EDGE) {
    return `call background dimensions must be between 1 and ${MAX_BACKGROUND_EDGE} pixels`;
  }
  return pictureError(bytes, image);
}

callBackgroundPngError.MAX_BYTES = MAX_BACKGROUND_BYTES;

module.exports = callBackgroundPngError;
