'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { homeIdentityValid } = require('./identity');

class MouseCopyReceiverState {
  constructor(directory, say) {
    this.directory = path.join(directory, 'mouse-copy-receiver');
    this.say = say;
  }

  file(target) { return path.join(this.directory, `${encodeURIComponent(target)}.json`); }

  creationFile(workspaceId) { return path.join(this.directory, 'create', `${encodeURIComponent(workspaceId)}.json`); }

  valid(record, target) {
    return record && typeof record === 'object' && !Array.isArray(record)
      && Object.keys(record).sort().join(',') === 'homeDevice,mouse,retiredAt,sessions,target,version,workDir'
      && record.version === 1 && record.target === target && typeof record.workDir === 'string' && !!record.workDir.trim()
      && homeIdentityValid({ id: record.mouse, aliases: [] }) && typeof record.homeDevice === 'string' && !!record.homeDevice.trim()
      && typeof record.retiredAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/.test(record.retiredAt)
      && Array.isArray(record.sessions) && new Set(record.sessions.map(row => row?.id)).size === record.sessions.length
      && record.sessions.every(row => row && typeof row === 'object' && !Array.isArray(row)
        && Object.keys(row).sort().join(',') === 'id,localSessionId' && typeof row.id === 'string' && !!row.id.trim()
        && (row.localSessionId === null || typeof row.localSessionId === 'string'));
  }

  load(file, valid, name) {
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!valid(record)) throw new Error('invalid');
      return record;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      this.say('warn', `${name}读不了，原记录保留，修复后重试。`);
      throw Object.assign(new Error(`${name}读不了。`), { code: 'copy_unavailable' });
    }
  }

  read(target) {
    return this.load(this.file(target), record => this.valid(record, target), '拷贝接管的旧会话记录');
  }

  readCreation(workspaceId) {
    return this.load(this.creationFile(workspaceId), record => record && typeof record === 'object' && !Array.isArray(record)
      && Object.keys(record).sort().join(',') === 'directory,mouse,version,workspaceId'
      && record.version === 1 && record.workspaceId === workspaceId && homeIdentityValid({ id: record.mouse, aliases: [] })
      && typeof record.directory === 'string' && path.isAbsolute(record.directory), '拷贝新建的文件夹记录');
  }

  prepareCreation(workspaceId, mouse, directory) {
    const record = { version: 1, workspaceId, mouse, directory };
    fs.mkdirSync(path.dirname(this.creationFile(workspaceId)), { recursive: true });
    atomicWrite(fs, this.creationFile(workspaceId), JSON.stringify(record));
    return record;
  }

  prepare(workspace, params, sessions) {
    const record = { version: 1, target: workspace.id, workDir: workspace.workDir, mouse: params.homeIdentity.id,
      homeDevice: params.homeDevice, retiredAt: params.retiredAt, sessions };
    fs.mkdirSync(this.directory, { recursive: true });
    atomicWrite(fs, this.file(workspace.id), JSON.stringify(record));
    return record;
  }

  clearFile(file) {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  clear(target) { this.clearFile(this.file(target)); }

  clearCreation(workspaceId) { this.clearFile(this.creationFile(workspaceId)); }
}

module.exports = MouseCopyReceiverState;
