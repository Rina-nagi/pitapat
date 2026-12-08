'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const avatarPngError = require('../../kit/avatarPng');

const VERSION = 1;
const DIRECTORY = 'workspace-archives';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createWorkspaceArchive({ dataDir, fileSystem = fs, now = () => new Date(), randomUUID = crypto.randomUUID } = {}) {
  const directory = path.join(dataDir, DIRECTORY);

  function fileFor(id) {
    if (typeof id !== 'string' || !ID.test(id)) {
      throw Object.assign(new Error('archive id is invalid'), { code: 'archive_unreadable' });
    }
    return path.join(directory, `${id}.json`);
  }

  function valid(record, id) {
    return record && typeof record === 'object' && !Array.isArray(record)
      && record.version === VERSION && record.id === id
      && typeof record.archivedAt === 'string'
      && (record.restoredAt === null || typeof record.restoredAt === 'string')
      && record.workspace && typeof record.workspace === 'object' && !Array.isArray(record.workspace)
      && typeof record.workspace.id === 'string' && typeof record.workspace.workDir === 'string'
      && Number.isSafeInteger(record.workspaceIndex) && record.workspaceIndex >= 0
      && Array.isArray(record.windows) && Array.isArray(record.windowIndexes)
      && record.windowIndexes.length === record.windows.length
      && record.windowIndexes.every(index => Number.isSafeInteger(index) && index >= 0)
      && record.windows.every(window => window && typeof window === 'object' && !Array.isArray(window)
        && typeof window.id === 'string' && window.workspace === record.workspace.id)
      && (record.avatarSkipped === undefined || typeof record.avatarSkipped === 'boolean')
      && !(record.avatarSkipped === true && record.avatarPngBase64 !== null)
      && (record.avatarPngBase64 === null || (typeof record.avatarPngBase64 === 'string'
        && !avatarPngError(Buffer.from(record.avatarPngBase64, 'base64'))));
  }

  function writeRecord(target, record) {
    fileSystem.mkdirSync(directory, { recursive: true });
    atomicWrite(fileSystem, target, `${JSON.stringify(record, null, 2)}\n`);
  }

  function read(id) {
    let record;
    try {
      record = JSON.parse(fileSystem.readFileSync(fileFor(id), 'utf8'));
    } catch (error) {
      throw Object.assign(new Error('archive cannot be read'), {
        code: 'archive_unreadable', cause: error,
      });
    }
    if (!valid(record, id)) {
      throw Object.assign(new Error('archive has an invalid shape'), { code: 'archive_unreadable' });
    }
    return record;
  }

  function create({ workspace, workspaceIndex, windows, windowIndexes, avatarPath }) {
    const id = randomUUID();
    let avatarPngBase64 = null;
    let avatarSkipped = false;
    if (fileSystem.existsSync(avatarPath)) {
      const avatar = fileSystem.readFileSync(avatarPath);
      if (avatarPngError(avatar)) avatarSkipped = true;
      else avatarPngBase64 = avatar.toString('base64');
    }
    const record = {
      version: VERSION,
      id,
      archivedAt: now().toISOString(),
      restoredAt: null,
      workspace,
      workspaceIndex,
      windows,
      windowIndexes,
      avatarPngBase64,
      avatarSkipped,
    };
    writeRecord(fileFor(id), record);
    return record;
  }

  function restoreAvatar(record, avatarPath) {
    if (record.avatarSkipped === true || record.avatarPngBase64 === null) return () => {};
    const previous = fileSystem.existsSync(avatarPath) ? fileSystem.readFileSync(avatarPath) : null;
    const next = Buffer.from(record.avatarPngBase64, 'base64');
    const write = (bytes) => {
      if (bytes === null) return fileSystem.rmSync(avatarPath, { force: true });
      fileSystem.mkdirSync(path.dirname(avatarPath), { recursive: true });
      const temp = `${avatarPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        fileSystem.writeFileSync(temp, bytes);
        fileSystem.renameSync(temp, avatarPath);
      } catch (error) {
        try { fileSystem.unlinkSync(temp); } catch { /* absent */ }
        throw error;
      }
    };
    write(next);
    return () => write(previous);
  }

  function position(value) {
    const invalid = Object.assign(new Error('archive page cursor is invalid'), { code: 'invalid_cursor' });
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid;
    const { mtimeMs, name } = value;
    if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) throw invalid;
    if (typeof name !== 'string' || name.length === 0) throw invalid;
    return { mtimeMs, name };
  }

  function newerFirst(left, right) {
    if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  }

  const unknownTime = 0;

  function page({ cursor = null, limit = 50 } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
    const after = cursor === null ? null : position(cursor);
    let names;
    try { names = fileSystem.readdirSync(directory).filter(name => name.endsWith('.json')); }
    catch (error) {
      if (error.code === 'ENOENT') return { entries: [], nextCursor: null };
      throw error;
    }
    const dated = [];
    for (const name of names) {
      let mtimeMs, statFailed = false;
      try { mtimeMs = fileSystem.statSync(path.join(directory, name)).mtimeMs; }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
        mtimeMs = unknownTime;
        statFailed = true;
      }
      if (after && newerFirst({ mtimeMs, name }, after) <= 0) continue;
      dated.push({ mtimeMs, name, statFailed });
    }
    dated.sort(newerFirst);
    const entries = dated.slice(0, limit).map(({ name, statFailed }) => {
      const id = name.slice(0, -5);
      if (statFailed) return { id, record: null };
      try { return { id, record: read(id) }; }
      catch { return { id, record: null }; }
    });
    const next = dated.length > limit ? dated[limit - 1] : null;
    return { entries, nextCursor: next && { mtimeMs: next.mtimeMs, name: next.name } };
  }

  function list() {
    let names;
    try { names = fileSystem.readdirSync(directory).filter(name => name.endsWith('.json')).sort(); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return names.map((name) => {
      const id = name.slice(0, -5);
      try { return { id, record: read(id) }; }
      catch { return { id, record: null }; }
    });
  }

  function markRestored(id) {
    const record = read(id);
    const restored = { ...record, restoredAt: now().toISOString() };
    writeRecord(fileFor(id), restored);
    return restored;
  }

  function remove(id) {
    fileSystem.rmSync(fileFor(id), { force: true });
  }

  return { create, list, page, read, restoreAvatar, markRestored, remove, directory };
}

module.exports = { createWorkspaceArchive, DIRECTORY, VERSION };
