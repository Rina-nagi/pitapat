'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const expandTilde = require('./expand-tilde');
const { pickWorkspaceAvatar } = require('./workspace-avatar-pick');

class WorkspaceCreate {
  static MAX_DISPLAY_NAME_LENGTH = 120;

  constructor({ rosterStore, validateConfig, say }) {
    Object.assign(this, { rosterStore, validateConfig, say });
  }

  static validDisplayName(value) {
    return typeof value === 'string' && !!value.trim() && value.trim().length <= WorkspaceCreate.MAX_DISPLAY_NAME_LENGTH;
  }

  static resolvedDirectory(value) {
    try { return fs.realpathSync(expandTilde(value)); }
    catch { return path.resolve(expandTilde(value)); }
  }

  static validationErrors(errors, baseline, workspaceId, windowIds = []) {
    const previous = new Set(baseline);
    const targets = [`workspace "${workspaceId}"`, ...windowIds.map(id => `agent "${id}"`)];
    const details = [];
    let conflict = false;
    for (const error of errors) {
      const relevant = targets.some(target => error.includes(target));
      if (!relevant && previous.has(error)) continue;
      if (/claimed by both|already claimed by another|same path as (?:workspace|agent)/.test(error)) conflict = true;
      else if (relevant) details.push(error);
      else details.push('工作区配置无效。');
    }
    if (conflict) details.push('和另一个工作区冲突。');
    return [...new Set(details)];
  }

  prepare({ displayName, workDir, id, ...settings }) {
    if (!WorkspaceCreate.validDisplayName(displayName)) {
      throw Object.assign(new Error('请填写工作区名字（最多120个字符）。'), { statusCode: 400 });
    }
    if (typeof workDir !== 'string' || !workDir.trim() || !path.isAbsolute(expandTilde(workDir.trim()))) {
      throw Object.assign(new Error('请选择或填写工作文件夹的完整路径。'), { statusCode: 400 });
    }
    let directory;
    try {
      directory = fs.realpathSync(expandTilde(workDir.trim()));
      if (!fs.statSync(directory).isDirectory()) throw new Error();
    } catch {
      throw Object.assign(new Error('工作文件夹不存在或无法读取，请重新选择。'), { statusCode: 400 });
    }
    if (this.rosterStore.workspaces.some(item => WorkspaceCreate.resolvedDirectory(item.workDir) === directory)) {
      throw Object.assign(new Error('这个文件夹已经属于另一个工作区，请选择其他文件夹。'), { statusCode: 409 });
    }
    return { ...settings, id, displayName: displayName.trim(), workDir: directory };
  }

  *directories(workspaceRoot, mouse) {
    const root = path.resolve(expandTilde(workspaceRoot));
    fs.mkdirSync(root, { recursive: true });
    for (let suffix = 1; ; suffix++) yield path.join(root, suffix === 1 ? mouse : `${mouse}-${suffix}`);
  }

  directory(workspaceRoot, mouse) {
    for (const directory of this.directories(workspaceRoot, mouse)) {
      try { fs.mkdirSync(directory); return directory; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  }

  reserveDirectory(workspaceRoot, mouse, reserve) {
    for (const directory of this.directories(workspaceRoot, mouse)) {
      if (this.registered(directory)) continue;
      try { fs.lstatSync(directory); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        reserve(directory);
        return directory;
      }
    }
  }

  resumeEmptyDirectory(workspaceRoot, directory) {
    if (path.dirname(directory) !== path.resolve(expandTilde(workspaceRoot))) throw new Error('workspace directory outside root');
    if (this.registered(directory)) throw new Error('workspace directory already registered');
    try { fs.mkdirSync(directory); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    this.assertEmptyDirectory(directory, workspaceRoot);
    return directory;
  }

  registered(directory) {
    return this.rosterStore.workspaces.some(space => WorkspaceCreate.samePath(expandTilde(space.workDir), directory));
  }

  static samePath(first, second) {
    const one = WorkspaceCreate.identity(first), other = WorkspaceCreate.identity(second);
    if (one || other) return WorkspaceCreate.sameIdentity(one, other);
    return WorkspaceCreate.sameIdentity(WorkspaceCreate.identity(path.dirname(first)), WorkspaceCreate.identity(path.dirname(second)))
      && WorkspaceCreate.sameEntryName(path.dirname(second), path.basename(first), path.basename(second));
  }

  static identity(value) {
    try { return fs.statSync(value, { bigint: true }); }
    catch { return null; }
  }

  static sameIdentity(one, other) {
    return !!one && !!other && one.dev === other.dev && one.ino === other.ino;
  }

  // Case folding and Unicode normalization differ per volume, and on Windows and ext4 casefold case sensitivity is a
  // per-directory flag a new child inherits, so ask a fresh child directory. Its path is longer than the real one, so
  // a name it cannot hold may still exist here: those are compared as text with case and normalization folded.
  static sameEntryName(directory, first, second) {
    if (first === second) return true;
    const probe = path.join(directory, `.mousecrew-probe-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(probe);
    try {
      try { fs.mkdirSync(path.join(probe, first)); }
      catch (error) {
        if (!['ENAMETOOLONG', 'EINVAL', 'EILSEQ'].includes(error.code)) throw error;
        const folded = name => name.normalize('NFKC').toUpperCase().toLowerCase();
        return folded(first) === folded(second);
      }
      return !!WorkspaceCreate.identity(path.join(probe, second));
    } finally { fs.rmSync(probe, { recursive: true, force: true }); }
  }

  reusableDirectory(workspaceRoot, directory) {
    if (path.dirname(directory) !== path.resolve(expandTilde(workspaceRoot)) || this.registered(directory)) return false;
    let entry;
    try { entry = fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
    return entry.isDirectory() && fs.readdirSync(directory).length === 0;
  }

  assertEmptyDirectory(directory, workspaceRoot) {
    const root = path.resolve(expandTilde(workspaceRoot));
    if (path.dirname(directory) !== root || !fs.statSync(directory).isDirectory()
      || fs.lstatSync(directory).isSymbolicLink() || fs.readdirSync(directory).length) {
      throw new Error('new workspace directory is no longer empty');
    }
  }

  commitEmpty(settings, workspaceRoot) {
    this.assertEmptyDirectory(settings.workDir, workspaceRoot);
    return this.commit(this.prepare(settings));
  }

  commit(next) {
    const { roster, workspaces: current } = this.rosterStore;
    const workspaces = [...current, next];
    const errors = WorkspaceCreate.validationErrors(this.validateConfig(roster, workspaces).errors,
      this.validateConfig(roster, current).errors, next.id);
    if (errors.length) throw Object.assign(new Error('工作区配置无效。'), { statusCode: 400, details: errors });
    try { this.rosterStore.commitRoster(roster, workspaces, () => {}); }
    catch { throw Object.assign(new Error('工作区未能保存，请重试。'), { statusCode: 500 }); }
    const avatar = pickWorkspaceAvatar({ workDir: next.workDir, workspaces, skipId: next.id });
    if (!avatar.written) this.say('warn', `workspace avatar not written: ${avatar.reason} (${next.workDir})`);
    return next;
  }
}

module.exports = WorkspaceCreate;
