'use strict';

// 工作区里那两份外部记忆库文件：路径那道门、四种 state、有上限地读、坏行只回固定人话。
// App 只读，⛔ 不写、不改、不删这两份文件，也不跑外部的程序。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const expandTilde = require('./expand-tilde');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const { entryLine, recallLine } = require('./external-memory-shapes');

const DIRECTORY = path.join('.mousecrew', 'external-memory');
const ENTRY_FILE = 'entries.jsonl';
const RECALL_FILE = 'recalls.jsonl';
const MAX_ENTRY_LINES = 5000;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_RECALL_BYTES = 2 * 1024 * 1024;
// 出厂格式说明写着「召回记录 App 只读最后 200 行」，和口子的 limit 上限是同一个数。
const MAX_RECALL_LINES = 200;
const MAX_LINE_BYTES = 64 * 1024;
const PROBLEMS_MAX = 20;
const STALE_MS = 30 * 60 * 1000;
const TOO_LONG = '这一行超过 64 KiB。';
const NEWLINE = 0x0a;
const BOM = [0xef, 0xbb, 0xbf];

const clip = (value, length) => Array.from(value).slice(0, length).join('');

// 一份文件在不在、算不算数。目录链（.mousecrew / external-memory）照写的门判：链接、
// 不是目录、不在原处都拒；文件本身要是普通文件；读不了（EACCES 这类）单独一档。
function locate(workDir) {
  const root = path.resolve(expandTilde(workDir));
  const gate = judgeMousecrewWritePath(root, { levels: ['external-memory'] });
  if (!gate.ok) {
    return {
      gate: gate.why === 'unreadable' ? 'unreadable' : 'refused',
      entries: { state: gate.why === 'unreadable' ? 'unreadable' : 'refused', updatedAt: null },
      recalls: { state: gate.why === 'unreadable' ? 'unreadable' : 'refused', updatedAt: null },
    };
  }
  return {
    gate: null,
    entries: inspect(path.join(root, DIRECTORY, ENTRY_FILE)),
    recalls: inspect(path.join(root, DIRECTORY, RECALL_FILE)),
  };
}

function inspect(file) {
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return { state: 'refused', file, size: 0, updatedAt: null };
    // 打开的那一份才算数：lstat 过了不等于读得了（chmod 000 这类算 unreadable），
    // 大小和时刻也从打开的那一份拿。
    fd = fs.openSync(file, 'r');
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      return { state: 'unreadable', file, size: 0, updatedAt: null };
    }
    return { state: 'present', file, size: opened.size, updatedAt: new Date(opened.mtimeMs).toISOString() };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable', file, size: 0, updatedAt: null };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// 判过的对象和读的对象必须是同一份：先按路径看它不是链接，打开以后拿 fstat 对回 dev / ino。
// 中间被原子换掉（对不上）、打不开、不是普通文件，都不读。
async function openVerified(file) {
  let before;
  try {
    before = await fs.promises.lstat(file);
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (!before.isFile()) return { state: 'refused' };
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      await handle.close();
      return { state: 'unreadable' };
    }
    return { state: 'present', handle, size: opened.size, ino: opened.ino, mtimeMs: opened.mtimeMs,
      updatedAt: new Date(opened.mtimeMs).toISOString() };
  } catch {
    if (handle) await handle.close().catch(() => {});
    return { state: 'unreadable' };
  }
}

// 接入完成那一刻的门：两份里任何一份过了路径那道门、是普通文件、不空。
function anyReady(workDir) {
  try {
    const located = locate(workDir);
    return [located.entries, located.recalls].some((item) => item.state === 'present' && item.size > 0);
  } catch {
    return false;
  }
}

async function readFrom(handle, offset, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  return buffer.subarray(0, bytesRead);
}

function pieceOf(piece, first) {
  if (piece.length > MAX_LINE_BYTES) return { tooLong: true };
  const body = first && BOM.every((byte, at) => piece[at] === byte) ? piece.subarray(3) : piece;
  const end = body.length > 0 && body[body.length - 1] === 0x0d ? body.length - 1 : body.length;
  return { text: body.subarray(0, end).toString('utf8') };
}

// 一段字节按行切开：行尾 \r 去掉，开头的 BOM 去掉，超过 64 KiB 的一行只留个记号。
function splitLines(buffer, first) {
  const lines = [];
  let start = 0;
  let head = first;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== NEWLINE) continue;
    lines.push(pieceOf(buffer.subarray(start, index), head));
    head = false;
    start = index + 1;
  }
  if (start < buffer.length) lines.push(pieceOf(buffer.subarray(start), head));
  return lines;
}

function problemsOf() {
  const problems = [];
  return {
    problems,
    add(line, why) {
      if (problems.length < PROBLEMS_MAX) problems.push({ line, why });
    },
  };
}

function shapeEntry(entry, workspaceId, links) {
  return {
    id: entry.id,
    workspaceId,
    content: entry.content,
    title: entry.title,
    focus: entry.focus,
    happenedAt: entry.happenedAt,
    type: entry.type,
    quote: entry.quote,
    quoteChecked: false,
    source: 'external',
    status: 'current',
    reviewReason: null,
    topics: entry.topics,
    valence: entry.valence,
    arousal: entry.arousal,
    tension: entry.tension,
    confidence: entry.confidence,
    links,
    triggers: entry.triggers,
    aliases: entry.aliases,
    antiTriggers: entry.antiTriggers,
    createdAt: null,
    updatedAt: entry.updatedAt,
  };
}

// 条目快照：只读前 5000 行、至多 16 MiB，到了就停。重复的 id 只认头一行。
async function readEntries(workDir, workspaceId) {
  const located = locate(workDir).entries;
  const empty = { entries: [], skipped: 0, problems: [], truncated: false, updatedAt: located.updatedAt };
  if (located.state !== 'present') return empty;
  const opened = await openVerified(located.file);
  // 这期间不在了 / 换成了链接：照判不了不读，回空的。
  if (opened.state === 'missing' || opened.state === 'refused') return empty;
  if (opened.state !== 'present') throw new Error('external unreadable');
  try {
    return await entriesOf(opened, workspaceId);
  } finally {
    await opened.handle.close();
  }
}

async function entriesOf(opened, workspaceId) {
  const length = Math.min(opened.size, MAX_ENTRY_BYTES);
  const buffer = await readFrom(opened.handle, 0, length);
  let lines = splitLines(buffer, true);
  let truncated = opened.size > length;
  // 读到的那一行可能正好被字节上限切断：丢掉它，别把半行当坏行报。
  if (truncated && buffer.length > 0 && buffer[buffer.length - 1] !== NEWLINE) lines = lines.slice(0, -1);
  if (lines.length > MAX_ENTRY_LINES) {
    lines = lines.slice(0, MAX_ENTRY_LINES);
    truncated = true;
  }
  const report = problemsOf();
  const parsed = [];
  const seen = new Set();
  let skipped = 0;
  lines.forEach((line, index) => {
    const where = index + 1;
    if (line.tooLong) {
      skipped += 1;
      report.add(where, TOO_LONG);
      return;
    }
    const result = entryLine(line.text);
    if (result.why) {
      skipped += 1;
      report.add(where, result.why);
      return;
    }
    if (seen.has(result.entry.id)) {
      skipped += 1;
      report.add(where, 'id 和前面某一行重复了，只认头一行。');
      return;
    }
    seen.add(result.entry.id);
    parsed.push(result.entry);
  });
  const ids = new Set(parsed.map((entry) => entry.id));
  return {
    entries: parsed.map((entry) => shapeEntry(entry, workspaceId, entry.links.filter((link) => ids.has(link.to)))),
    skipped,
    problems: report.problems,
    truncated,
    updatedAt: opened.updatedAt,
  };
}

// 召回记录：只读文件最后 2 MiB、最多最后 200 行，最新的在前。
async function recallLines(opened) {
  const length = Math.min(opened.size, MAX_RECALL_BYTES);
  const buffer = await readFrom(opened.handle, opened.size - length, length);
  let body = buffer;
  if (opened.size > length) {
    const cut = buffer.indexOf(NEWLINE);
    body = cut === -1 ? Buffer.alloc(0) : buffer.subarray(cut + 1);
  }
  const all = splitLines(body, opened.size === length);
  const lines = all.slice(-MAX_RECALL_LINES);
  // 整份都读到了才报绝对行号；被 2 MiB 截过就从读到的那一段起算。
  return { lines, offset: opened.size > length ? 0 : all.length - lines.length };
}

const digest = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);

const roundOf = (round, text, used, snapshot) => {
  const base = digest(text);
  const count = (used.get(base) || 0) + 1;
  used.set(base, count);
  return {
    id: count === 1 ? base : `${base}-${count}`,
    at: round.at,
    windowId: round.window,
    windowName: round.window,
    messageId: null,
    messageExcerpt: clip(round.message, 120),
    mode: 'external',
    surfaced: round.surfaced.map((item) => ({
      entryId: item.id,
      title: item.title ?? snapshot.get(item.id)?.title ?? null,
      focus: snapshot.get(item.id)?.focus ?? null,
      hits: [],
      why: item.why,
      ...(item.score === null ? {} : { score: item.score }),
    })),
    blocked: round.blocked.map((item) => ({
      entryId: item.id,
      title: snapshot.get(item.id)?.title ?? null,
      reason: 'external',
      word: null,
      why: item.why,
    })),
    error: round.error,
    errorCode: round.error ? 'external_error' : null,
    raw: [],
  };
};

async function readRecalls(workDir, limit, entries = []) {
  const located = locate(workDir).recalls;
  const empty = { rounds: [], skipped: 0, problems: [] };
  if (located.state !== 'present') return empty;
  const opened = await openVerified(located.file);
  if (opened.state === 'missing' || opened.state === 'refused') return empty;
  if (opened.state !== 'present') throw new Error('external unreadable');
  try {
    return await roundsOf(opened, limit, entries);
  } finally {
    await opened.handle.close();
  }
}

async function roundsOf(opened, limit, entries) {
  const { lines, offset } = await recallLines(opened);
  const snapshot = new Map(entries.map((entry) => [entry.id, entry]));
  const report = problemsOf();
  const used = new Map();
  const rounds = [];
  let skipped = 0;
  for (let index = lines.length - 1; index >= 0 && rounds.length < limit; index -= 1) {
    const line = lines[index];
    if (line.tooLong) {
      skipped += 1;
      report.add(offset + index + 1, TOO_LONG);
      continue;
    }
    const result = recallLine(line.text);
    if (result.why) {
      skipped += 1;
      report.add(offset + index + 1, result.why);
      continue;
    }
    rounds.push(roundOf(result.round, line.text, used, snapshot));
  }
  return { rounds, skipped, problems: report.problems };
}

async function lastRecall(located) {
  if (located.state !== 'present') return null;
  const opened = await openVerified(located.file);
  // 这期间不在了 / 换成了链接：照判不了不读；判过之后读不了（打不开、被换掉）是读失败，往上抛，
  // 口子回固定的 external_unreadable。
  if (opened.state === 'missing' || opened.state === 'refused') return null;
  if (opened.state !== 'present') throw new Error('external unreadable');
  try {
    return await lastRecallOf(opened);
  } finally {
    await opened.handle.close();
  }
}

async function lastRecallOf(opened) {
  const { lines } = await recallLines(opened);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].tooLong) continue;
    const result = recallLine(lines[index].text);
    if (!result.why) return result.round.at;
  }
  return null;
}

// 给界面那一眼：两份各自什么状态、条目快照是不是旧了（召回记录最后一轮比快照晚 30 分钟以上）。
async function readSummary(workDir) {
  const located = locate(workDir);
  const { entries, recalls } = located;
  const lastAt = await lastRecall(recalls);
  const stale = !!lastAt && entries.state === 'present' && recalls.state === 'present'
    && Date.parse(lastAt) - Date.parse(entries.updatedAt) > STALE_MS;
  return {
    entries: { state: entries.state, updatedAt: entries.updatedAt, stale },
    recalls: { state: recalls.state, updatedAt: recalls.updatedAt, lastAt },
  };
}

module.exports = {
  anyReady, readEntries, readRecalls, readSummary,
  locate, openVerified, readFrom, pieceOf, problemsOf, shapeEntry,
  MAX_ENTRY_LINES, MAX_ENTRY_BYTES, MAX_LINE_BYTES, TOO_LONG,
};