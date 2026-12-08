'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const MachineIdentity = require('./machine-identity');

const MAX_FILES = 1000;
const SKILL_LIMIT = 1024 * 1024;
const MOUSE_LIMIT = 16 * 1024 * 1024;
const BATCH_LIMIT = 8 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

function fail(statusCode, code, message) {
  throw Object.assign(new Error(message), { statusCode, code });
}

function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

class MouseFiles {
  constructor({ directory, bodies, docFiles, docLimit, say }) {
    this.directory = path.join(directory, 'mouse-files');
    this.machineIdentity = new MachineIdentity({ directory });
    this.bodies = bodies;
    this.docs = new Set(Object.values(docFiles));
    this.docLimit = docLimit;
    this.say = say;
    this.queues = new Map();
  }

  registered(mouse) {
    if (!this.bodies.isRegistered(mouse)) fail(404, 'not_registered', '这只鼠还没有登记身体。');
  }

  validPath(value) {
    if (typeof value !== 'string' || value.includes('\\') || value.includes('\0')) return false;
    const parts = value.split('/');
    if (parts.length > 8 || parts.some(part => !part || part === '..' || part === '.')) return false;
    return this.docs.has(value) || (parts.length >= 4 && parts[0] === '.agents' && parts[1] === 'skills'
      && !parts[2].startsWith('mousecrew-'));
  }

  paths(values) {
    if (!Array.isArray(values) || values.some(value => !this.validPath(value))
      || new Set(values).size !== values.length) fail(400, 'invalid_paths', '只能读写说明书和非 mousecrew 的 skill 文件，路径不能重复或越界。');
  }

  changes(values) {
    if (!Array.isArray(values) || values.some(value => !value || typeof value !== 'object'
      || Object.keys(value).sort().join(',') !== 'content,expectedSha256,path')) {
      fail(400, 'invalid_changes', '每份改动需要路径、期望旧 sha256 和 base64 内容（删除写 null）。');
    }
    this.paths(values.map(value => value.path));
    const changes = values.map(value => {
      if (value.expectedSha256 !== null && (typeof value.expectedSha256 !== 'string' || !SHA256.test(value.expectedSha256))) {
        fail(400, 'invalid_sha256', '期望旧 sha256 必须是 64 位小写十六进制，原来没有写 null。');
      }
      return { path: value.path, expectedSha256: value.expectedSha256, data: this.decode(value.path, value.content) };
    });
    if (changes.reduce((total, value) => total + (value.data?.length || 0), 0) > BATCH_LIMIT) {
      fail(413, 'batch_too_large', '一批写入的内容不能超过 8 MiB。');
    }
    return changes;
  }

  decode(file, content) {
    if (content === null) return null;
    if (typeof content !== 'string' || content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) {
      fail(400, 'invalid_base64', '文件内容需要完整的 base64，删除写 null。');
    }
    const data = Buffer.from(content, 'base64');
    if (data.toString('base64') !== content) fail(400, 'invalid_base64', '文件的 base64 内容不正确。');
    if (data.length > (this.docs.has(file) ? this.docLimit : SKILL_LIMIT)) fail(413, 'file_too_large', '这份说明书或 skill 超过单份大小上限。');
    return data;
  }

  location(mouse) {
    return path.join(this.directory, digest(mouse));
  }

  enqueue(mouse, action) {
    const previous = this.queues.get(mouse) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => { this.registered(mouse); return action(); });
    this.queues.set(mouse, next);
    return next.finally(() => { if (this.queues.get(mouse) === next) this.queues.delete(mouse); });
  }

  async snapshot(mouse) {
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(this.location(mouse), 'index.json'), 'utf8'));
      if (data?.version !== 1 || !data.files || Array.isArray(data.files) || typeof data.files !== 'object') throw new Error();
      if (Object.entries(data.files).some(([file, entry]) => !this.validPath(file) || !entry
        || !SHA256.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0)) throw new Error();
      return data.files;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      fail(500, 'files_unavailable', '鼠的文件清单读不了，原文件没有修改。');
    }
  }

  list(mouse) {
    this.registered(mouse);
    return this.enqueue(mouse, async () => ({ homeDevice: this.machineIdentity.read(), files: Object.entries(await this.snapshot(mouse))
      .sort(([left], [right]) => left < right ? -1 : 1).map(([file, entry]) => ({ path: file, ...entry })) }));
  }

  read(mouse, paths) {
    this.registered(mouse);
    this.paths(paths);
    return this.enqueue(mouse, async () => {
      const files = await this.snapshot(mouse);
      if (paths.reduce((total, file) => total + (files[file]?.bytes || 0), 0) > BATCH_LIMIT) {
        fail(413, 'batch_too_large', '一批读回的内容不能超过 8 MiB。');
      }
      const contents = await Promise.all(paths.map(async file => ({ path: file, content: files[file]
        ? (await fs.promises.readFile(path.join(this.location(mouse), 'contents', files[file].sha256))).toString('base64') : null })));
      return { files: contents };
    });
  }

  write(mouse, changes, device) {
    this.registered(mouse);
    const validated = this.changes(changes);
    return this.enqueue(mouse, () => this.commit(mouse, validated, device));
  }

  plan(files, changes, device) {
    const next = { ...files };
    const contents = new Map();
    const results = changes.map(change => {
      const current = files[change.path]?.sha256 ?? null;
      if (current !== change.expectedSha256) return { path: change.path, written: false, sha256: current };
      const sha256 = change.data === null ? null : digest(change.data);
      if (change.data === null) delete next[change.path];
      else {
        next[change.path] = { sha256, bytes: change.data.length, modifiedAt: new Date().toISOString(), device };
        contents.set(sha256, change.data);
      }
      return { path: change.path, written: true, sha256 };
    });
    if (Object.keys(next).length > MAX_FILES || Object.values(next).reduce((total, entry) => total + entry.bytes, 0) > MOUSE_LIMIT) {
      fail(413, 'mouse_too_large', '写完后每只鼠最多 1000 份文件、合计 16 MiB。');
    }
    return { files: next, contents, results };
  }

  async commit(mouse, changes, device) {
    const current = await this.snapshot(mouse);
    const next = this.plan(current, changes, device);
    if (!next.results.some(result => result.written)) return { results: next.results };
    const directory = this.location(mouse);
    const contents = path.join(directory, 'contents');
    try {
      fs.mkdirSync(contents, { recursive: true });
      for (const [sha256, data] of next.contents) atomicWrite(fs, path.join(contents, sha256), data);
      atomicWrite(fs, path.join(directory, 'index.json'), JSON.stringify({ version: 1, files: next.files }) + '\n');
    } catch {
      fail(500, 'files_unavailable', '鼠的文件保存失败，这批修改没有生效。');
    }
    await this.collect(contents, next.files);
    return { results: next.results };
  }

  async collect(directory, files) {
    const referenced = new Set(Object.values(files).map(entry => entry.sha256));
    try {
      for (const name of await fs.promises.readdir(directory)) {
        if (SHA256.test(name) && !referenced.has(name)) await fs.promises.unlink(path.join(directory, name));
      }
    } catch {
      this.say('warn', '鼠的文件已经保存，但旧内容没有清理完；下次写入会再清理。');
    }
  }
}

module.exports = MouseFiles;
module.exports.MAX_FILES = MAX_FILES;
module.exports.SKILL_LIMIT = SKILL_LIMIT;
module.exports.MOUSE_LIMIT = MOUSE_LIMIT;
module.exports.BATCH_LIMIT = BATCH_LIMIT;
