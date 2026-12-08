import { attachmentType } from './attachmentType.js';
import { shrinkAttachment, browserImageIO } from './attachmentShrink.js';

// FileReader encodes binary without spreading large buffers into a call stack.
export async function encodeAttachment({ file }) {
  const upload = await shrinkAttachment(file, browserImageIO);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取附件「${file.name}」，请重新选择。`));
    reader.onabort = () => reject(new Error(`附件「${file.name}」读取已取消。`));
    reader.onload = () => {
      const result = String(reader.result), comma = result.indexOf(',');
      if (comma < 0) { reject(new Error(`无法读取附件「${file.name}」。`)); return; }
      resolve({ name: file.name, type: attachmentType(file), data: result.slice(comma + 1) });
    };
    reader.readAsDataURL(upload);
  });
}
