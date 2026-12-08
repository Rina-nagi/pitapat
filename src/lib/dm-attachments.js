const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { imageDimensions } = require('./image-dimensions');

const LIMITS = Object.freeze({
  count: 10,
  fileBytes: 4 * 1024 * 1024,
  totalBytes: 12 * 1024 * 1024,
});
// Attachments travel inside the JSON body as base64 (4/3 the bytes); the extra
// MiB covers the message text, file names, data-URL prefixes and the JSON itself.
const REQUEST_BYTES = Math.ceil(LIMITS.totalBytes / 3) * 4 + 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMAGE_EXTENSIONS = Object.freeze({
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
});
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function mib(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function limitMegabytes(bytes) {
  return mib(bytes).replace(/\.0$/, '');
}

const REQUEST_TOO_LARGE = `整条消息超过 ${limitMegabytes(REQUEST_BYTES)} MB 了，附件加起来最多 ${limitMegabytes(LIMITS.totalBytes)} MB，分几条发吧。`;

function tooManyAttachments(count) {
  return `一条消息最多带 ${LIMITS.count} 个附件，这条带了 ${count} 个，分几条发吧。`;
}

function fileTooLarge(index, bytes) {
  return `第 ${index + 1} 个文件有 ${mib(bytes)} MB，单个最多 ${limitMegabytes(LIMITS.fileBytes)} MB。`;
}

function totalTooLarge(bytes) {
  return `这几样加起来 ${mib(bytes)} MB，一条最多 ${limitMegabytes(LIMITS.totalBytes)} MB，分几条发吧。`;
}

function attachmentError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function safeName(value) {
  const leaf = path.basename(value.replaceAll('\\', '/'));
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '')
    .slice(0, 180);
  return cleaned || 'attachment';
}

function inside(candidate, parent) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function imageType(bytes) {
  if (bytes.length >= 8
      && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function imageStorageName(name, type) {
  const cleaned = safeName(name);
  const extensions = IMAGE_EXTENSIONS[type];
  return extensions.includes(path.extname(cleaned).toLowerCase())
    ? cleaned
    : `${cleaned}${extensions[0]}`;
}

function prepareAttachments(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw attachmentError('attachments must be an array');
  if (input.length > LIMITS.count) {
    throw attachmentError(tooManyAttachments(input.length));
  }

  let total = 0;
  return input.map((attachment, index) => {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
      throw attachmentError(`attachment ${index + 1} must be an object`);
    }
    if (typeof attachment.name !== 'string' || !attachment.name.trim()) {
      throw attachmentError(`attachment ${index + 1} needs a name`);
    }
    if (typeof attachment.type !== 'string'
        || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(attachment.type)) {
      throw attachmentError(`attachment ${index + 1} needs a valid MIME type`);
    }
    if (typeof attachment.data !== 'string' || !attachment.data.length
        || attachment.data.length % 4 !== 0 || !BASE64.test(attachment.data)) {
      throw attachmentError(`attachment ${index + 1} content must be base64`);
    }
    const bytes = Buffer.from(attachment.data, 'base64');
    if (bytes.toString('base64') !== attachment.data) {
      throw attachmentError(`attachment ${index + 1} content must be base64`);
    }
    if (bytes.length > LIMITS.fileBytes) {
      throw attachmentError(fileTooLarge(index, bytes.length));
    }
    total += bytes.length;
    if (total > LIMITS.totalBytes) {
      throw attachmentError(totalTooLarge(total));
    }
    const suppliedType = attachment.type.toLowerCase();
    const detectedType = imageType(bytes);
    const type = detectedType || (suppliedType.startsWith('image/')
      ? 'application/octet-stream'
      : suppliedType);
    return {
      originalName: attachment.name.trim(),
      name: detectedType
        ? imageStorageName(attachment.name.trim(), detectedType)
        : safeName(attachment.name.trim()),
      type,
      data: attachment.data,
      bytes,
    };
  });
}

class DmAttachments {
  constructor(workDir, agentId, deps = {}) {
    this.workDir = fs.realpathSync(workDir);
    this.root = path.join(this.workDir, '.mousecrew', 'uploads', agentId);
    this.now = deps.now || (() => new Date());
    this.uuid = deps.uuid || crypto.randomUUID;
  }

  // 附件根只有一个算法：这里。给「按位置 + 路径读附件」的位置解析用（file-browser 的 upload: 位置），
  // 别处不许再拼 `.mousecrew/uploads/<id>`。managedRoot(false) 附带根的存在性与软链判定（没建/软链 → null）。
  static rootFor(workDir, agentId) {
    return new DmAttachments(workDir, agentId).managedRoot(false);
  }

  static homeDirectory(directory) {
    return path.join(fs.realpathSync(directory), 'private-dm-attachments');
  }

  managedRoot(create) {
    const directories = [
      path.dirname(path.dirname(this.root)),
      path.dirname(this.root),
      this.root,
    ];
    for (const directory of directories) {
      if (create) {
        try {
          fs.mkdirSync(directory);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      let stat;
      try {
        stat = fs.lstatSync(directory);
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    }
    return fs.realpathSync(this.root) === this.root ? this.root : null;
  }

  save(input) {
    return this._store(prepareAttachments(input));
  }

  saveWorkspaceFiles(input, existing = []) {
    if (!Array.isArray(input) || !input.length) {
      throw attachmentError('paths must be a non-empty array');
    }
    if (!Array.isArray(existing)) throw new Error('existing attachments must be an array');
    if (existing.length + input.length > LIMITS.count) {
      throw attachmentError(tooManyAttachments(existing.length + input.length));
    }
    let total = existing.reduce((sum, record) => sum + record.size, 0);
    const prepared = input.map((requestedPath, index) => {
      if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
        throw attachmentError(`file ${index + 1} needs a path`);
      }
      const candidate = path.resolve(this.workDir, requestedPath);
      let resolved;
      try {
        resolved = fs.realpathSync(candidate);
      } catch (error) {
        if (error.code === 'ENOENT') {
          throw attachmentError(`file ${index + 1} does not exist`);
        }
        throw error;
      }
      if (!inside(resolved, this.workDir)) {
        throw attachmentError(`file ${index + 1} must be a file inside the workspace`);
      }
      const pathStat = fs.statSync(resolved);
      if (!pathStat.isFile()) {
        throw attachmentError(`file ${index + 1} must be a file inside the workspace`);
      }
      if (pathStat.size > LIMITS.fileBytes) {
        throw attachmentError(fileTooLarge(index, pathStat.size));
      }
      let descriptor;
      let bytes;
      try {
        descriptor = fs.openSync(resolved, 'r');
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile()) {
          throw attachmentError(`file ${index + 1} must be a file inside the workspace`);
        }
        if (stat.size > LIMITS.fileBytes) {
          throw attachmentError(fileTooLarge(index, stat.size));
        }
        const chunks = [];
        let length = 0;
        while (length <= LIMITS.fileBytes) {
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, LIMITS.fileBytes + 1 - length));
          const read = fs.readSync(descriptor, chunk, 0, chunk.length, null);
          if (!read) break;
          chunks.push(chunk.subarray(0, read));
          length += read;
        }
        if (length > LIMITS.fileBytes) {
          throw attachmentError(fileTooLarge(index, length));
        }
        bytes = Buffer.concat(chunks, length);
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
      }
      total += bytes.length;
      if (total > LIMITS.totalBytes) {
        throw attachmentError(totalTooLarge(total));
      }
      const type = imageType(bytes) || 'application/octet-stream';
      const originalName = path.basename(requestedPath.replaceAll('\\', '/'));
      return {
        originalName,
        name: IMAGE_TYPES.has(type) ? imageStorageName(originalName, type) : safeName(originalName),
        type,
        data: bytes.toString('base64'),
        bytes,
      };
    });
    return this._store(prepared);
  }

  _store(prepared) {
    if (!prepared.length) return { records: [], images: [], batchDirectory: null };

    const root = this.managedRoot(true);
    if (!root) throw new Error('attachment storage must use plain directories inside the workspace');
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const batchName = `${stamp}-${this.uuid()}`;
    const staging = path.join(root, `.${batchName}.tmp`);
    const batchDirectory = path.join(root, batchName);
    try {
      fs.mkdirSync(staging);
      for (const [index, attachment] of prepared.entries()) {
        attachment.storedName = `${stamp}-${index + 1}-${attachment.name}`;
        fs.writeFileSync(path.join(staging, attachment.storedName), attachment.bytes, { flag: 'wx' });
      }
      fs.renameSync(staging, batchDirectory);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }

    const records = prepared.map((attachment) => ({
      name: attachment.originalName,
      type: attachment.type,
      size: attachment.bytes.length,
      path: path.join(batchDirectory, attachment.storedName),
      ...imageDimensions(attachment.bytes, attachment.type),
    }));
    const images = prepared.filter((attachment) => IMAGE_TYPES.has(attachment.type)).map((attachment) => ({
      type: 'image',
      data: attachment.data,
      mimeType: attachment.type,
    }));
    return { records, images, batchDirectory };
  }

  removeBatch(batchDirectory) {
    const root = this.managedRoot(false);
    if (root && batchDirectory && inside(batchDirectory, root)) {
      fs.rmSync(batchDirectory, { recursive: true, force: true });
    }
  }

  resolve(requestedPath) {
    if (typeof requestedPath !== 'string' || !requestedPath) {
      throw attachmentError('path query is required');
    }
    const root = this.managedRoot(false);
    if (!root) return null;
    const candidate = path.resolve(requestedPath);
    if (!inside(candidate, root)) return null;
    let resolved;
    try {
      resolved = fs.realpathSync(candidate);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!inside(resolved, root) || !fs.statSync(resolved).isFile()) return null;
    return candidate;
  }

  capture(records) {
    return records.map(record => {
      const file = this.resolve(record.path);
      if (!file || fs.realpathSync(file) !== file || fs.lstatSync(file).isSymbolicLink()) throw new Error('attachment unavailable');
      const stat = fs.statSync(file);
      return { path: file, bytes: fs.readFileSync(file), mode: stat.mode, name: record.name, type: record.type };
    });
  }

  deleteCaptured(items) {
    for (const item of items) {
      if (this.resolve(item.path) !== item.path || fs.realpathSync(item.path) !== item.path || fs.lstatSync(item.path).isSymbolicLink()) {
        throw new Error('attachment unavailable');
      }
      fs.unlinkSync(item.path);
    }
  }

  restoreCaptured(items) {
    for (const item of items) {
      try { fs.lstatSync(item.path); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const root = this.managedRoot(false);
        const parent = path.dirname(item.path);
        if (!root || !inside(item.path, root) || !inside(parent, root) || fs.realpathSync(parent) !== parent) {
          throw new Error('attachment storage unavailable');
        }
        fs.writeFileSync(item.path, item.bytes, { flag: 'wx', mode: item.mode });
      }
    }
  }

  deliveryText(message, records, directImages) {
    const lines = records
      .filter((record) => !directImages || !IMAGE_TYPES.has(record.type))
      .map((record) => `The user attached a file: ${record.path}`);
    if (!message && !lines.length) return 'The user attached image(s).';
    return [message, ...lines].filter(Boolean).join('\n');
  }
}

DmAttachments.prepareAttachments = prepareAttachments;
DmAttachments.LIMITS = LIMITS;
DmAttachments.IMAGE_TYPES = IMAGE_TYPES;
DmAttachments.REQUEST_BYTES = REQUEST_BYTES;
DmAttachments.REQUEST_TOO_LARGE = REQUEST_TOO_LARGE;

module.exports = DmAttachments;
