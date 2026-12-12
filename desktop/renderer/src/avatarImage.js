import { deviceSource } from './deviceSource.js';

const MAX_EDGE = 2048;
const formats = [
  { name: 'PNG', type: 'image/png', extensions: ['png'] },
  { name: 'JPG', type: 'image/jpeg', extensions: ['jpg', 'jpeg'] },
  { name: 'WebP', type: 'image/webp', extensions: ['webp'] },
  { name: 'AVIF', type: 'image/avif', extensions: ['avif'] },
  { name: 'GIF', type: 'image/gif', extensions: ['gif'] },
  { name: 'BMP', type: 'image/bmp', extensions: ['bmp'] },
  { name: 'HEIC', type: 'image/heic', extensions: ['heic'], convert: true },
  { name: 'HEIF', type: 'image/heif', extensions: ['heif'], convert: true },
  { name: 'TIFF', type: 'image/tiff', extensions: ['tif', 'tiff'], convert: true },
];
const acceptFormats = typeof deviceSource.convertAvatarImage === 'function'
  ? formats
  : [
      ...formats.filter(format => format.type === 'image/jpeg'),
      ...formats.filter(format => !format.convert && format.type !== 'image/jpeg'),
    ];
export const avatarExtensions = acceptFormats.flatMap(format => format.extensions);
export const avatarAccept = acceptFormats.flatMap(format => [format.type, ...format.extensions.map(extension => `.${extension}`)]).join(',');

export async function prepareAvatarImage(file) {
  const type = file.type.toLowerCase(), extension = file.name?.split('.').at(-1).toLowerCase();
  const format = formats.find(format => format.type === type || (!type && format.extensions.includes(extension)));
  if (!format) return { error: '请选择 PNG、JPG、WebP、AVIF、GIF、BMP、HEIC、HEIF 或 TIFF 图片。' };
  if (file.size > 50 * 1024 * 1024) return { error: '图片太大了，请选择 50 MB 以内的图片。' };
  const unsupported = `这台电脑读不了 ${format.name} 图片，先转成 JPG 或 PNG 再试。`;
  const unreadable = `这张 ${format.name} 图片读不了，换一张试试。`;
  let decoded;
  try {
    let source = file;
    if (format.convert) {
      if (typeof deviceSource.convertAvatarImage !== 'function') return { error: unsupported };
      const result = await deviceSource.convertAvatarImage(new Uint8Array(await file.arrayBuffer()), MAX_EDGE);
      if (!result?.ok) return { error: result?.error?.code === 'avatar_format_unsupported' ? unsupported : unreadable };
      source = new Blob([result.value], { type: 'image/png' });
    }
    decoded = await createImageBitmap(source, { imageOrientation: 'from-image' });
    const edge = Math.max(decoded.width, decoded.height);
    if (!decoded.width || !decoded.height) throw new Error('empty image');
    if (edge > MAX_EDGE) {
      const resized = await createImageBitmap(decoded, {
        resizeWidth: Math.max(1, Math.round(decoded.width * MAX_EDGE / edge)),
        resizeHeight: Math.max(1, Math.round(decoded.height * MAX_EDGE / edge)),
        resizeQuality: 'high',
      });
      decoded.close(); decoded = resized;
    }
    return { image: decoded };
  } catch {
    decoded?.close();
    return { error: unreadable };
  }
}
