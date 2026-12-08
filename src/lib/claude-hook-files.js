'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const WorkspaceHooks = require('./workspace-hooks');
const jsonErrorLine = require('./json-error-line');
const validateManifest = require('../../kit/core/hooks/validateManifest');

class ClaudeHookFiles {
  constructor(workDir) {
    this.root = path.resolve(workDir);
    try { this.root = fs.realpathSync(this.root); }
    catch (error) { this.rootProblem = error.code !== 'ENOENT'; }
    this.sources = ['.claude/settings.json', '.claude/settings.local.json'];
    this.manifest = '.agents/hooks.json';
  }

  inspect(relative) {
    if (this.rootProblem) return { status: 'invalid', refused: true };
    let target = this.root;
    for (const part of relative.split('/')) {
      target = path.join(target, part);
      try {
        const stat = fs.lstatSync(target);
        if (stat.isSymbolicLink()) return { status: 'symlink', refused: true };
        const inside = path.relative(this.root, fs.realpathSync(target));
        if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
          return { status: 'symlink', refused: true };
        }
        if (target === path.resolve(this.root, relative)) return { status: 'ready', stat };
        if (!stat.isDirectory()) return { status: 'invalid', refused: true };
      } catch (error) {
        return { status: error.code === 'ENOENT' ? 'missing' : 'invalid', refused: error.code !== 'ENOENT' };
      }
    }
  }

  safe() {
    const directories = ['.claude', '.agents', '.mousecrew', '.mousecrew/hooks-backup'];
    for (const relative of [...directories, ...this.sources, this.manifest]) {
      const read = this.inspect(relative);
      if (read.refused || (directories.includes(relative) && read.stat && !read.stat.isDirectory())) return false;
    }
    return true;
  }

  parseSource(record) {
    const text = record.bytes.toString('utf8');
    try {
      record.settings = JSON.parse(text);
    } catch (error) {
      const line = jsonErrorLine(text, error);
      return { ...record, status: 'invalid', ...line !== null && { line } };
    }
    const settings = record.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ...record, status: 'invalid' };
    try {
      validateManifest({ hooks: settings.hooks === undefined ? {} : settings.hooks });
      return { ...record, status: 'ready' };
    } catch { return { ...record, status: 'invalid' }; }
  }

  async read(relative) {
    const state = this.inspect(relative);
    const record = { path: relative, absolutePath: path.resolve(this.root, relative), status: state.status,
      bytes: null, mode: state.stat ? state.stat.mode & 0o7777 : null };
    if (state.status !== 'ready') return record;
    if (!state.stat.isFile()) return { ...record, status: 'invalid' };
    let handle;
    try {
      handle = await fs.promises.open(record.absolutePath, 'r');
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== state.stat.dev || opened.ino !== state.stat.ino) {
        return { ...record, status: 'invalid' };
      }
      record.bytes = await handle.readFile();
    } catch (error) {
      return { ...record, status: error.code === 'ENOENT' ? 'missing' : 'invalid' };
    } finally {
      if (handle) {
        try { await handle.close(); }
        catch { return { ...record, status: 'invalid' }; }
      }
    }
    return relative === this.manifest
      ? { ...record, ...WorkspaceHooks.parse(record.bytes.toString('utf8')) }
      : this.parseSource(record);
  }

  unchanged(snapshot) {
    for (const record of [...snapshot.sources, snapshot.manifest]) {
      const state = this.inspect(record.path);
      let bytes = null, status = state.status;
      if (status === 'ready' && state.stat.isFile()) {
        try { bytes = fs.readFileSync(record.absolutePath); }
        catch (error) { status = error.code === 'ENOENT' ? 'missing' : 'invalid'; }
      } else if (status === 'ready') status = 'invalid';
      if (record.bytes === null) {
        if (bytes !== null || record.status !== status) return false;
      } else if (bytes === null || !record.bytes.equals(bytes)) return false;
    }
    return true;
  }

  async snapshot() {
    const records = await Promise.all([...this.sources, this.manifest].map(relative => this.read(relative)));
    const hash = crypto.createHash('sha256');
    for (const record of records) {
      hash.update(`${record.path}\0`);
      if (record.bytes === null) hash.update(`state:${record.status}\0`);
      else hash.update(`bytes:${record.bytes.length}:`).update(record.bytes);
    }
    return { sources: records.slice(0, 2), manifest: records[2], fingerprint: hash.digest('hex') };
  }
}

module.exports = ClaudeHookFiles;
