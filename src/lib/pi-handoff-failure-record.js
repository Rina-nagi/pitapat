'use strict';

const path = require('node:path');

const DIRECTORY = '.mousecrew-handoff-prewrite-failed';
const KEEP = 3;
const RECORD_EXTENSION = '.jsonl';
const CAUSE_EXTENSION = '.json';
const CAUSE_VALUE = /^[A-Za-z0-9_.-]{1,64}$/;

function causeValue(value, { nullable = false } = {}) {
  if (value === null || value === undefined) return nullable ? null : 'unknown';
  return typeof value === 'string' && CAUSE_VALUE.test(value) ? value : 'unknown';
}

function failureCause(cause) {
  return {
    reason: causeValue(cause?.reason),
    detail: causeValue(cause?.detail, { nullable: true }),
  };
}

function unreportedSessionFile(fs, record) {
  const directory = path.join(record.root, 'sessions');
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => {
      const file = path.join(directory, entry.name);
      return { file, modifiedAt: fs.statSync(file).mtimeMs };
    })
    .sort((left, right) => right.modifiedAt - left.modifiedAt || right.file.localeCompare(left.file));
  return files[0]?.file || null;
}

function retainPiHandoffFailureRecord(fs, sessionDir, windowId, record) {
  const reported = record?.runner?.currentSessionFile;
  const source = typeof reported === 'string' && path.isAbsolute(reported)
    ? reported
    : unreportedSessionFile(fs, record);
  if (!source) return null;
  if (!fs.statSync(source).isFile()) throw new Error('Pi handoff fork session record is not a file');
  const directory = path.join(path.resolve(sessionDir), DIRECTORY);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const timestamp = new Date(record.startedAt).toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const owner = encodeURIComponent(windowId).replaceAll('-', '%2D');
  const target = path.join(
    directory,
    `${owner}--${timestamp}-${path.basename(record.root)}.jsonl`,
  );
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o600);
  const reasonFile = `${target.slice(0, -RECORD_EXTENSION.length)}${CAUSE_EXTENSION}`;
  try {
    fs.writeFileSync(reasonFile, `${JSON.stringify(failureCause(record?.failureCause))}\n`);
    fs.chmodSync(reasonFile, 0o600);
  } catch (error) {
    fs.rmSync(reasonFile, { force: true });
    fs.rmSync(target, { force: true });
    throw error;
  }
  const files = fs.readdirSync(directory)
    .filter(name => {
      const separator = name.indexOf('--');
      return separator !== -1 && name.slice(0, separator) === owner && name.endsWith(RECORD_EXTENSION);
    })
    .sort();
  for (const name of files.slice(0, -KEEP)) {
    fs.rmSync(path.join(directory, name), { force: true });
    fs.rmSync(path.join(directory, `${name.slice(0, -RECORD_EXTENSION.length)}${CAUSE_EXTENSION}`), { force: true });
  }
  return target;
}

function removePiHandoffFailureRecords(fs, sessionDir, windowId, startedAt) {
  const directory = path.join(path.resolve(sessionDir), DIRECTORY);
  const owner = `${encodeURIComponent(windowId).replaceAll('-', '%2D')}--`;
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(owner) || !entry.name.endsWith(RECORD_EXTENSION)) continue;
    const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-/.exec(entry.name.slice(owner.length));
    const at = stamp && Date.parse(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z`);
    if (!Number.isFinite(at) || at < Date.parse(startedAt)) continue;
    fs.rmSync(path.join(directory, `${entry.name.slice(0, -RECORD_EXTENSION.length)}${CAUSE_EXTENSION}`), { force: true });
    fs.rmSync(path.join(directory, entry.name));
    count++;
  }
  return count;
}

function relativePiHandoffFailureRecordPath(target) {
  return path.join(path.basename(path.dirname(target)), path.basename(target));
}

module.exports = { retainPiHandoffFailureRecord, relativePiHandoffFailureRecordPath, removePiHandoffFailureRecords };
