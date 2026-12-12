'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const atomicWrite = require('../../kit/core/private-file/atomicWrite');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');
const {
  isObject, nameKey, validateName, checkedExternalUrl, validateSecretMap, validAuthorization,
} = require('./external-mcp-entry');

const FILE_ERROR = 'external_mcp_file_unsafe';
const MAX_ENTRIES = 100;

function entryProblem(entry, entries) {
  if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id) return '没有编号';
  const nameProblem = validateName(entry.name, entries, entry.id);
  if (nameProblem) return nameProblem;
  if (typeof entry.enabled !== 'boolean' || !Array.isArray(entry.workspaceIds)) return '开关或勾选的工作区不对';
  if (entry.workspaceIds.some(id => typeof id !== 'string' || !id)) return '勾选的工作区不对';
  if (entry.type === 'command') {
    if (typeof entry.command !== 'string' || !entry.command.trim()) return '没有启动命令';
    if (!Array.isArray(entry.args) || entry.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      return '参数不是字符串列表，或带空字符';
    }
    const envProblem = validateSecretMap(entry.env, 'env');
    if (envProblem) return envProblem;
  } else if (entry.type === 'url') {
    if (!checkedExternalUrl(entry.url)) return '网址用不了（只收 https，或本机的 http）';
    const headerProblem = validateSecretMap(entry.headers, 'headers');
    if (headerProblem) return headerProblem;
  } else return '连法装不下';
  if (entry.oauth !== undefined && !validAuthorization(entry)) return '授权信息不对';
  return null;
}

function validEntries(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) return false;
  const ids = new Set();
  const names = new Set();
  for (const entry of entries) {
    if (entryProblem(entry, entries) || ids.has(entry.id)) return false;
    ids.add(entry.id);
    const key = nameKey(entry.name);
    if (names.has(key)) return false;
    names.add(key);
  }
  return true;
}

function validImport(value) {
  return value === undefined || (isObject(value) && Number.isInteger(value.count) && value.count >= 0
    && typeof value.seen === 'boolean');
}

class ExternalMcpStore {
  constructor({ file, privateFiles } = {}) {
    if (typeof file !== 'string' || !file) throw new TypeError('external MCP file is required');
    this.file = file;
    this.privateFiles = privateFiles;
  }

  read() {
    let stat;
    try { stat = fs.statSync(this.file); }
    catch (error) {
      return error.code === 'ENOENT'
        ? { entries: [], claudeCodeImport: null, error: null }
        : { entries: [], claudeCodeImport: null, error: FILE_ERROR };
    }
    try {
      if (process.platform === 'win32') {
        if (!stat.isFile()) throw new Error('not a file');
        (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      } else if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('unsafe');
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value?.version !== 1 || !validEntries(value.entries) || !validImport(value.claudeCodeImport)) {
        throw new Error('invalid');
      }
      return {
        entries: value.entries.map(entry => ({
          ...entry,
          args: entry.type === 'command' ? [...entry.args] : [],
          env: entry.type === 'command' ? { ...entry.env } : {},
          headers: entry.type === 'url' ? { ...entry.headers } : {},
          workspaceIds: [...entry.workspaceIds],
        })),
        claudeCodeImport: value.claudeCodeImport ? { ...value.claudeCodeImport } : null,
        error: null,
      };
    } catch {
      return { entries: [], claudeCodeImport: null, error: FILE_ERROR };
    }
  }

  get(id) {
    const snapshot = this.read();
    if (snapshot.error) return { entry: null, error: snapshot.error };
    return { entry: snapshot.entries.find(entry => entry.id === id) || null, error: null };
  }

  update(change, { claudeCodeImport } = {}) {
    const snapshot = this.read();
    if (snapshot.error) {
      const error = new Error(snapshot.error);
      error.code = snapshot.error;
      throw error;
    }
    const draft = snapshot.entries.map(entry => ({
      ...entry,
      args: [...entry.args],
      env: { ...entry.env },
      headers: { ...entry.headers },
      workspaceIds: [...entry.workspaceIds],
    }));
    const entries = change(draft) || draft;
    const previous = new Map(snapshot.entries.map(entry => [entry.id, entry]));
    for (const entry of entries) {
      const old = previous.get(entry.id);
      if (entry.type !== 'url' || (old && old.url !== entry.url)) delete entry.oauth;
    }
    if (!validEntries(entries)) {
      const error = new Error('invalid external MCP list');
      error.code = 'invalid_request';
      throw error;
    }
    this.write(entries, claudeCodeImport === undefined ? snapshot.claudeCodeImport : claudeCodeImport);
    return entries;
  }

  markImportSeen() {
    const snapshot = this.read();
    if (snapshot.error) throw Object.assign(new Error(snapshot.error), { code: snapshot.error });
    const marker = snapshot.claudeCodeImport;
    if (!marker || marker.seen) return;
    this.update(entries => entries, { claudeCodeImport: { ...marker, seen: true } });
  }

  setAuthorization(id, url, revision, value) {
    let saved;
    this.update(entries => {
      const entry = entries.find(entry => entry.id === id);
      if (entry?.type !== 'url' || entry.url !== url || (entry.oauth?.revision ?? null) !== revision) {
        throw Object.assign(new Error('授权配置已经改变，请重试。'), { code: 'external_mcp_authorization_changed' });
      }
      saved = { ...value, url, revision: crypto.randomUUID() };
      entry.oauth = saved;
    });
    return saved;
  }

  write(entries, claudeCodeImport = null) {
    const directory = path.dirname(this.file);
    if (process.platform === 'win32') {
      (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(directory);
    } else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const value = { version: 1, entries, ...(claudeCodeImport ? { claudeCodeImport } : {}) };
    atomicWrite(fs, this.file, `${JSON.stringify(value)}\n`, 0o600);
    syncFile(this.file);
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
    syncDirectory(directory, process.platform);
  }
}

module.exports = ExternalMcpStore;
module.exports.FILE_ERROR = FILE_ERROR;
module.exports.MAX_ENTRIES = MAX_ENTRIES;
module.exports.entryProblem = entryProblem;
module.exports.validEntries = validEntries;