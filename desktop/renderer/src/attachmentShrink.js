import { attachmentType } from './attachmentType.js';

export function attachmentSize(width, height) {
  const edge = Math.max(width, height);
  if (edge <= 2000) return null;
  return { width: Math.max(1, Math.round(width * 2000 / edge)), height: Math.max(1, Math.round(height * 2000 / edge)) };
}

export const browserImageIO = {
  read: file => URL.createObjectURL(file),
  decode: source => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = source;
  }),
  createCanvas: () => document.createElement('canvas'),
  release: source => URL.revokeObjectURL(source),
};

export async function shrinkAttachment(file, io) {
  const type = attachmentType(file);
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) return file;
  let source;
  try {
    source = await io.read(file);
    const image = await io.decode(source);
    const size = attachmentSize(image.naturalWidth, image.naturalHeight);
    if (!size) return file;
    const canvas = io.createCanvas();
    canvas.width = size.width; canvas.height = size.height;
    canvas.getContext('2d').drawImage(image, 0, 0, size.width, size.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, type));
    return blob && blob.type === type && blob.size < file.size ? blob : file;
  } catch {
    return file;
  } finally {
    if (source !== undefined) io.release(source);
  }
}
