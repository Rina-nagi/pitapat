const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { latestDailyBackup } = require('./db-backup');
const { BUSY_TIMEOUT_MS } = require('./db-connection');

// SQLite's primary result codes for "this file is not a database" (26) and
// "the image is malformed" (11). Anything else — a held lock, a permission
// denial, a full disk — is not a corrupt file and must be thrown untouched.
const CORRUPT = new Set([11, 26]);

function isCorrupt(error) {
  const errcode = Number(error && error.errcode);
  return Number.isInteger(errcode) && CORRUPT.has(errcode & 0xff);
}

// SQLite's own words on one line, capped: the first line of the check output
// (the `*** in database main ***` header) plus the detail under it, which is
// where the actual reason lives.
function sqliteWords(value) {
  return String(value ?? '').replace(/\s*\n\s*/g, ' ').trim().slice(0, 200);
}

// Read-only, so a damaged file is not written to by the check itself: a
// read-write connection would fold a stray -wal into the database on close.
// "Fine" has exactly one shape — one row saying ok. Errors that mean the file
// is corrupt answer { ok: false }; every other error (unable to open, readonly
// directory, held lock) is thrown as it came.
function inspectDatabase(dbPath) {
  let handle = null;
  try {
    handle = new DatabaseSync(dbPath, { readOnly: true });
    handle.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const rows = handle.prepare('PRAGMA quick_check').all();
    if (rows.length === 1 && Object.values(rows[0])[0] === 'ok') return { ok: true };
    return { ok: false, detail: sqliteWords(rows.length ? Object.values(rows[0])[0] : '(no rows)') };
  } catch (error) {
    if (!isCorrupt(error)) throw error;
    return { ok: false, detail: sqliteWords(error.message || error.errstr) };
  } finally {
    if (handle) try { handle.close(); } catch { /* the check already answered */ }
  }
}

function formatLocal(at) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} `
    + `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

// The one sentence a refused start says about a damaged database. It carries
// SQLite's own words and where the newest daily backup is; it never carries
// anything read out of the database.
function corruptFailure(dbPath, detail) {
  const { latest, unreadable } = latestDailyBackup(path.dirname(dbPath), path.basename(dbPath));
  const where = latest
    ? `最近一份备份在 ${latest.path}（${formatLocal(latest.at)}）`
    : unreadable
      ? `最近一份备份查不出来（列数据目录报 ${unreadable}）`
      : '还没有备份';
  return new Error(`库坏了（${sqliteWords(detail)}）。${where}`);
}

// 体检过了、后面几步再抛 11 / 26 ⇒ 关掉这次的连接、换成同一句。
function corruptFail(dbPath, db, error) {
  try { db.close(); } catch { /* the handle is already unusable */ }
  throw corruptFailure(dbPath, error.message || error.errstr);
}

// 同一个转换包成一层：要包的那几步照原样写，别的错原样抛。
function corruptGuard(dbPath, db) {
  return (run) => {
    try {
      return run();
    } catch (error) {
      if (!isCorrupt(error)) throw error;
      return corruptFail(dbPath, db, error);
    }
  };
}

// 开读写连接交给 build（建表、迁移、编查询）：哪一步抛都先关掉这次的连接再原样抛。
// 抛出去以后谁也拿不到它，它会一直占着库文件，Windows 上库文件就删不掉。
function openReadWrite(dbPath, build) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    return build(db);
  } catch (error) {
    try { db.close(); } catch { /* corruptFail already closed it */ }
    throw error;
  }
}

module.exports = { isCorrupt, inspectDatabase, corruptFailure, corruptFail, corruptGuard, openReadWrite };