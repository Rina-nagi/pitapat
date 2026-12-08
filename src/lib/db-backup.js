const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Daily backups of the database file, beside it and named after it. One writer
// (the boot-time pass in server.js), so names are how a backup is recognised:
// only `<库名>.daily-<读得成时刻>` counts, and every place that deletes, counts,
// finds the newest, or asks "is there one for today" reads the name the same way.
const DAILY_TAG = 'daily';
const KEEP = 3;
const STAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

function dailyBackupName(dbPath, now) {
  return `${dbPath}.${DAILY_TAG}-${now.toISOString().replace(/[:.]/g, '-')}`;
}

function stampOf(name, base) {
  const prefix = `${base}.${DAILY_TAG}-`;
  if (!name.startsWith(prefix)) return null;
  const match = STAMP.exec(name.slice(prefix.length));
  if (!match) return null;
  const at = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isNaN(at.getTime()) ? null : at;
}

function dailyFrom(dir, entries, base) {
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => ({ name: entry.name, path: path.join(dir, entry.name), at: stampOf(entry.name, base) }))
    .filter((entry) => entry.at)
    .sort((left, right) => left.at - right.at);
}

function listDailyBackups(dir, base) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return dailyFrom(dir, entries, base);
}

// A directory that cannot be listed is not "no backups": the caller that has to
// say something out loud gets the code instead of an empty answer.
function latestDailyBackup(dir, base) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return { latest: null, unreadable: error.code || 'EIO' };
  }
  const backups = dailyFrom(dir, entries, base);
  return { latest: backups.length ? backups[backups.length - 1] : null, unreadable: null };
}

// Half-written copies this pass may have left behind (a VACUUM cut short by
// disk-full or SIGKILL). Best effort: a directory that cannot be listed just
// leaves them for the next pass. A name is ours only after the shared daily
// stamp recognises it, and only regular files are removed — another writer's
// `daily-not-a-time.partial` or a link is not ours to delete.
const PARTIALS = ['.partial-journal', '.partial'];

function sweepPartials(dir, base) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return { count: 1, code: error.code };
  }
  let count = 0, code = null;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const suffix = PARTIALS.find((ending) => entry.name.endsWith(ending));
    if (!suffix || !stampOf(entry.name.slice(0, -suffix.length), base)) continue;
    try { fs.unlinkSync(path.join(dir, entry.name)); } catch (error) { count++; code ||= error.code; }
  }
  return { count, code };
}

function day(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function copyOpens(file) {
  const handle = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = handle.prepare('PRAGMA quick_check').all();
    return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
  } finally {
    handle.close();
  }
}

// One boot-time pass. It runs from a setImmediate after listen(), so nothing
// here may throw: every failure is one warn line (which step, which error code,
// never a path) and the server keeps serving. A failure never removes an older
// backup; the one that could not be deleted stays for the next pass.
function runDailyBackup({ db, dbPath, now = new Date(), say = () => {} }) {
  // The book can be closed under a boot that is already shutting down; a
  // complaint that fails to land must not become the uncaught error instead.
  const notice = (level, text) => { try { say(level, text); } catch { /* the book is gone */ } };
  const started = Date.now();
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  const name = dailyBackupName(dbPath, now);
  const partial = `${name}.partial`;
  let step = 'list';
  try {
    // Directory entries, not the target a name points at: a live or dangling
    // symlink on the backup name is already someone's entry and is not ours to
    // rename over. A directory that cannot be listed answers neither "taken"
    // nor "already one today", so the pass stops before it writes anything.
    const taken = fs.readdirSync(dir);
    if (listDailyBackups(dir, base).some((entry) => day(entry.at) === day(now))) return { skipped: 'today' };
    if (taken.includes(path.basename(name))) return { skipped: 'name-taken' };
    step = 'sweep';
    sweepPartials(dir, base);
    step = 'vacuum';
    db.prepare('VACUUM INTO ?').run(partial);
    step = 'verify';
    if (!copyOpens(partial)) {
      throw Object.assign(new Error('backup failed quick_check'), { code: 'quick_check_failed' });
    }
    step = 'rename';
    fs.renameSync(partial, name);
    step = 'prune';
    const kept = listDailyBackups(dir, base);
    const stale = kept.slice(0, Math.max(0, kept.length - KEEP));
    const failed = [];
    for (const entry of stale) {
      try { fs.unlinkSync(entry.path); } catch (error) { failed.push(error.code || 'unknown'); }
    }
    if (failed.length) {
      notice('warn', `每日备份删旧的没删掉：${failed.join('、')}；留下的下次再删`);
      return { pruned: false };
    }
    notice('info', `每日备份 ${path.basename(name)}，${fs.statSync(name).size} 字节，用了 ${Date.now() - started} 毫秒`);
    return { created: name };
  } catch (error) {
    try { fs.unlinkSync(partial); } catch { /* 删不掉留给下次扫 */ }
    notice('warn', `每日备份没成（${step}）：${error.code || 'unknown'}`);
    return { failed: step };
  }
}

module.exports = {
  DAILY_TAG, dailyBackupName, listDailyBackups, latestDailyBackup, runDailyBackup, sweepPartials,
};