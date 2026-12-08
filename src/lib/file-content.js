// 文件内容类型识别：扩展名 → MIME 表、图片魔数嗅探、文本判定。
// 从 file-browser.js 拆出（干活的账撞 400 行上限那次）；归属：底座（别的块都能引）。
const { TextDecoder } = require('node:util');

const TEXT_MIME = new Map([
  ['.css', 'text/css'], ['.csv', 'text/csv'], ['.html', 'text/html'], ['.htm', 'text/html'],
  ['.js', 'text/javascript'], ['.jsx', 'text/javascript'], ['.json', 'application/json'],
  ['.log', 'text/plain'], ['.md', 'text/markdown'], ['.mjs', 'text/javascript'],
  ['.py', 'text/x-python'], ['.sh', 'text/x-shellscript'], ['.toml', 'application/toml'],
  ['.ts', 'text/typescript'], ['.tsx', 'text/typescript'], ['.txt', 'text/plain'],
  ['.xml', 'application/xml'], ['.yaml', 'application/yaml'], ['.yml', 'application/yaml'],
]);

const BINARY_MIME = new Map([
  ['.gz', 'application/gzip'], ['.pdf', 'application/pdf'], ['.tar', 'application/x-tar'],
  ['.wasm', 'application/wasm'], ['.zip', 'application/zip'],
]);

function imageType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a'
      || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function isText(bytes, extension, truncated) {
  if (bytes.includes(0)) return false;
  if (TEXT_MIME.has(extension)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
    return true;
  } catch {
    return false;
  }
}

module.exports = { TEXT_MIME, BINARY_MIME, imageType, isText };
