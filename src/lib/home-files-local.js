'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const docs = require('./workspace-docs');
const { atomicWrite } = require('./atomic-file');
const { SKILL_LIMIT } = require('./mouse-files');

function failure(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

class HomeFilesLocal {
  constructor(root, validator) {
    this.root = root;
    this.validator = validator;
  }

  static sha(data) {
    return data === null ? null : crypto.createHash('sha256').update(data).digest('hex');
  }

  directory(parts) {
    let target = this.root;
    for (const part of parts) {
      target = path.join(target, part);
      try { fs.mkdirSync(target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure('local_unavailable', '本机文件夹不是可写的普通目录。');
    }
  }

  location(file) {
    this.validator.paths([file]);
    const parts = file.split('/');
    let target = this.root;
    for (let index = 0; index < parts.length; index++) {
      target = path.join(target, parts[index]);
      try {
        const stat = fs.lstatSync(target);
        if (stat.isSymbolicLink()) return { state: 'symlink' };
        if (index < parts.length - 1 && !stat.isDirectory()) throw new Error();
      } catch (error) {
        if (error.code === 'ENOENT') return { target: path.join(this.root, ...parts), state: 'missing' };
        throw failure('local_unavailable', '本机这一份读不了。', 422);
      }
    }
    return { target, state: 'present' };
  }

  read(file) {
    const found = this.location(file);
    if (found.state === 'symlink') return found;
    if (found.state === 'missing') return { ...found, sha256: null, data: null, modifiedAt: null };
    let fd;
    try {
      fd = fs.openSync(found.target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw failure('local_unavailable', '本机这一份不是普通文件。', 422);
      const limit = Object.values(docs.DOC_FILES).includes(file) ? docs.DOC_LIMIT : SKILL_LIMIT;
      if (stat.size > limit) throw failure('file_too_large', '超过单份大小上限。', 413);
      const bytes = Buffer.alloc(limit + 1);
      let length = 0, count;
      while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count;
      const data = bytes.subarray(0, length);
      this.validator.decode(file, data.toString('base64'));
      return { ...found, data, sha256: HomeFilesLocal.sha(data), mode: stat.mode & 0o777, modifiedAt: stat.mtime.toISOString() };
    } catch (error) {
      if (error.code === 'ENOENT') return { target: found.target, state: 'missing', sha256: null, data: null, modifiedAt: null };
      if (error.statusCode) throw error;
      throw failure('local_unavailable', '本机这一份读不了。', 422);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  skills(check) {
    const paths = new Set();
    const visit = parts => {
      check();
      const directory = path.join(this.root, ...parts);
      try {
        if (parts.some((_, index) => fs.lstatSync(path.join(this.root, ...parts.slice(0, index + 1))).isSymbolicLink())) return;
        for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
          check();
          const next = [...parts, item.name], file = next.join('/');
          if (item.isSymbolicLink() || (parts.length === 2 && item.name.startsWith('mousecrew-'))) continue;
          if (item.isDirectory() && next.length < 8) visit(next);
          else if (item.isFile() && this.validator.validPath(file)) paths.add(file);
        }
      } catch (error) { check(); if (error.code !== 'ENOENT') throw failure('local_unavailable', '本机 skill 目录读不了。', 422); }
    };
    visit(['.agents', 'skills']);
    return [...paths];
  }

  replace(file, previous, data, check) {
    check();
    this.directory(file.split('/').slice(0, -1));
    const current = this.read(file);
    if (current.state === 'symlink' || current.sha256 !== previous.sha256) throw failure('local_changed', '本机这一份刚改过。');
    const key = Object.keys(docs.DOC_FILES).find(key => docs.DOC_FILES[key] === file);
    if (key) {
      if (data !== null && !Buffer.from(data.toString('utf8'), 'utf8').equals(data)) throw failure('invalid_doc_encoding', '说明书不是完整 UTF-8。');
      if (data === null) docs.clear(this.root, key); else docs.write(this.root, key, data.toString('utf8'));
    } else {
      if (current.data !== null) docs.backup(this.root, `skill--${HomeFilesLocal.sha(Buffer.from(file))}`, current.data);
      if (this.read(file).sha256 !== previous.sha256) throw failure('local_changed', '本机这一份刚改过。');
      if (data === null) { if (current.data !== null) fs.unlinkSync(current.target); }
      else atomicWrite(fs, current.target, data, current.mode ?? 0o600);
    }
  }
}

module.exports = HomeFilesLocal;
