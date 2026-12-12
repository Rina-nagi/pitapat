'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const avatarPngError = require('../../kit/avatarPng');
const callBackgroundPngError = require('./call-background-png');
const workspaceAvatarPath = require('./workspace-avatar-path');
const workspaceCallBackgroundPath = require('./workspace-call-background-path');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../../kit/core/mousecrew-write/describeMousecrewWriteRefusal');

const VERSION = 1;
const DIRECTORY = 'workspace-archives';
const IMAGE_MODE = 0o644;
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
      && validImage(record.avatarPngBase64, avatarPngError)
      && (record.callBackgroundPngBase64 === undefined
        || validImage(record.callBackgroundPngBase64, callBackgroundPngError));
  }

  function validImage(base64, imageError) {
    return base64 === null || (typeof base64 === 'string' && !imageError(Buffer.from(base64, 'base64')));
  }

  function readImage(file, imageError) {
    if (!fileSystem.existsSync(file)) return { base64: null, skipped: false };
    const bytes = fileSystem.readFileSync(file);
    if (imageError(bytes)) return { base64: null, skipped: true };
    return { base64: bytes.toString('base64'), skipped: false };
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

  function create({ workspace, workspaceIndex, windows, windowIndexes, avatarPath, callBackgroundPath }) {
    const id = randomUUID();
    const avatar = readImage(avatarPath, avatarPngError);
    const record = {
      version: VERSION,
      id,
      archivedAt: now().toISOString(),
      restoredAt: null,
      workspace,
      workspaceIndex,
      windows,
      windowIndexes,
      avatarPngBase64: avatar.base64,
      avatarSkipped: avatar.skipped,
      callBackgroundPngBase64: readImage(callBackgroundPath, callBackgroundPngError).base64,
    };
    writeRecord(fileFor(id), record);
    return record;
  }

  function writeImage(workDir, file, bytes) {
    const verdict = judgeMousecrewWritePath(workDir, { levels: [], fs: fileSystem });
    if (!verdict.ok) {
      const refusal = new Error(`the workspace's ${verdict.at} ${describeMousecrewWriteRefusal(verdict)}`);
      throw verdict.why === 'unreadable' ? refusal : Object.assign(refusal, { code: 'mousecrew_not_plain_directory' });
    }
    if (bytes === null) return fileSystem.rmSync(file, { force: true });
    fileSystem.mkdirSync(path.dirname(file), { recursive: true });
    return atomicWrite(fileSystem, file, bytes, IMAGE_MODE);
  }

  function restoreImages(record, workDir) {
    const archived = [
      [workspaceAvatarPath(workDir), record.avatarSkipped === true ? null : record.avatarPngBase64],
      [workspaceCallBackgroundPath(workDir), record.callBackgroundPngBase64 ?? null],
    ].filter(([, base64]) => base64 !== null);
    const written = [];
    const rollback = () => {
      for (const [file, previous] of written.reverse()) writeImage(workDir, file, previous);
    };
    try {
      for (const [file, base64] of archived) {
        const previous = fileSystem.existsSync(file) ? fileSystem.readFileSync(file) : null;
        writeImage(workDir, file, Buffer.from(base64, 'base64'));
        written.push([file, previous]);
      }
    } catch (error) {
      rollback();
      throw error;
    }
    return rollback;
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

  return { create, list, page, read, restoreImages, markRestored, remove, directory };
}

module.exports = { createWorkspaceArchive, DIRECTORY, VERSION };
