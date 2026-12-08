'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const acpHome = require('./acp-home');

const INDEX = 'conversation_summaries.db';
const BUSY_MS = 5000;

function dataRoot(cfg) {
  return path.join(acpHome(cfg), '.gemini', 'antigravity-cli');
}

const quote = name => `"${name.replaceAll('"', '""')}"`;

function tables(db, types) {
  return db.prepare('PRAGMA table_list').all()
    .filter(row => row.schema === 'main' && types.includes(row.type) && !row.name.startsWith('sqlite_'))
    .map(row => row.name);
}

function columns(db, table) {
  return db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name);
}

function occurrences(db, id) {
  let count = 0;
  for (const table of tables(db, ['table', 'shadow'])) {
    for (const column of columns(db, table)) {
      count += db.prepare(`SELECT count(*) AS n FROM ${quote(table)}
        WHERE instr(CAST(${quote(column)} AS BLOB), CAST(? AS BLOB)) > 0`).get(id).n;
    }
  }
  return count;
}

// Same-length byte replacement keeps every protobuf length prefix that wraps the id valid.
function replaceId(db, from, to) {
  for (const table of tables(db, ['table'])) {
    for (const column of columns(db, table)) {
      const value = quote(column);
      db.prepare(`UPDATE ${quote(table)} SET ${value} = CASE typeof(${value})
        WHEN 'text' THEN CAST(replace(CAST(${value} AS BLOB), CAST(? AS BLOB), CAST(? AS BLOB)) AS TEXT)
        ELSE CAST(replace(CAST(${value} AS BLOB), CAST(? AS BLOB), CAST(? AS BLOB)) AS BLOB) END
        WHERE instr(CAST(${value} AS BLOB), CAST(? AS BLOB)) > 0`).run(from, to, from, to, from);
    }
  }
}

function copySession(root, sessionId, copyId) {
  if (Buffer.byteLength(sessionId) !== Buffer.byteLength(copyId)) throw new Error('新旧会话编号长度不同');
  const directory = path.join(root, 'conversations');
  const target = path.join(directory, `${copyId}.db`);
  const source = new DatabaseSync(path.join(directory, `${sessionId}.db`), { readOnly: true });
  let journal;
  try {
    journal = source.prepare('PRAGMA journal_mode').get().journal_mode;
    source.prepare('VACUUM INTO ?').run(target);
  } finally {
    source.close();
  }
  const copy = new DatabaseSync(target);
  try {
    replaceId(copy, sessionId, copyId);
    if (occurrences(copy, sessionId) !== 0) throw new Error('副本里还有旧会话编号，存法认不出');
    if (journal === 'wal') copy.exec('PRAGMA journal_mode = WAL');
  } finally {
    copy.close();
  }
}

function removeIndexRows(root, copyId) {
  const file = path.join(root, INDEX);
  if (!fs.existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    for (const table of tables(db, ['table', 'virtual'])) {
      if (columns(db, table).includes('conversation_id')) {
        db.prepare(`DELETE FROM ${quote(table)} WHERE conversation_id = ?`).run(copyId);
      }
    }
  } finally {
    db.close();
  }
}

function removeCopy(root, copyId) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries.filter(item => item.isDirectory())) {
    for (const name of fs.readdirSync(path.join(root, entry.name))) {
      if (name.startsWith(copyId)) fs.rmSync(path.join(root, entry.name, name), { recursive: true, force: true });
    }
  }
  removeIndexRows(root, copyId);
}

function writeTarget(params, cfg) {
  const call = params?.toolCall;
  return call?.name === 'write_file' && typeof call.rawInput?.Path === 'string'
    ? path.resolve(cfg.workDir, call.rawInput.Path) : null;
}

function readOnlyTool(params) {
  return params?.toolCall?.name === 'read_file' ? 'read_file' : null;
}

module.exports = Object.freeze({ dataRoot, copySession, removeCopy, writeTarget, readOnlyTool });
