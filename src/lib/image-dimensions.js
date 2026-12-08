'use strict';

const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function size(width, height) {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    ? { width, height } : null;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(bytes) {
  return bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    && bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR'
    ? size(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) : null;
}

function gif(bytes) {
  const signature = bytes.toString('latin1', 0, 6);
  return bytes.length >= 13 && (signature === 'GIF87a' || signature === 'GIF89a')
    ? size(bytes.readUInt16LE(6), bytes.readUInt16LE(8)) : null;
}

function webp(bytes) {
  if (bytes.length < 30 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return null;
  const fileEnd = 8 + bytes.readUInt32LE(4), chunkEnd = 20 + bytes.readUInt32LE(16);
  if (fileEnd > bytes.length || chunkEnd > fileEnd) return null;
  const chunk = bytes.toString('latin1', 12, 16);
  if (chunk === 'VP8X' && chunkEnd >= 30) return size(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
  if (chunk === 'VP8L' && chunkEnd >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === 'VP8 ' && chunkEnd >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return size(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
  }
  return null;
}

function exifQuarterTurn(bytes, start, end) {
  if (end - start < 14 || bytes.toString('latin1', start, start + 6) !== 'Exif\0\0') return false;
  const tiff = start + 6, order = bytes.toString('latin1', tiff, tiff + 2);
  if (order !== 'II' && order !== 'MM') return false;
  const u16 = at => order === 'II' ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at);
  const directory = tiff + (order === 'II' ? bytes.readUInt32LE(tiff + 4) : bytes.readUInt32BE(tiff + 4));
  if (directory + 2 > end) return false;
  for (let index = 0, entry = directory + 2; index < u16(directory) && entry + 12 <= end; index += 1, entry += 12) {
    if (u16(entry) === 0x0112) return u16(entry + 8) >= 5 && u16(entry + 8) <= 8;
  }
  return false;
}

function jpeg(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let turned = false;
  for (let at = 2; at + 4 <= bytes.length;) {
    const marker = bytes[at + 1];
    if (bytes[at] !== 0xff || marker === 0xda || marker === 0xd9) return null;
    if (marker === 0xff) { at += 1; continue; }
    const length = bytes.readUInt16BE(at + 2), end = at + 2 + length;
    if (length < 2 || end > bytes.length) return null;
    if (marker === 0xe1) turned = turned || exifQuarterTurn(bytes, at + 4, end);
    if (JPEG_FRAMES.has(marker)) {
      const found = length >= 8 && length >= 8 + 3 * bytes[at + 9] ? size(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)) : null;
      return found && turned ? { width: found.height, height: found.width } : found;
    }
    at = end;
  }
  return null;
}

const READERS = { 'image/png': png, 'image/gif': gif, 'image/webp': webp, 'image/jpeg': jpeg };

function imageDimensions(bytes, type) {
  return Object.hasOwn(READERS, type) ? READERS[type](bytes) : null;
}

module.exports = { imageDimensions };
