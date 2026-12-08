'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readEntryPage } = require('../src/lib/external-memory-pages');
const { decodeCursor } = require('../src/lib/list-page');

const DIRECTORY = path.join('.mousecrew', 'external-memory');
const MAX_LINE_BYTES = 64 * 1024;

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-pages-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, DIRECTORY);
  const file = path.join(directory, 'entries.jsonl');
  const write = (text) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, text);
  };
  const writeLines = (lines) => write(lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  return { root, directory, file, write, writeLines };
}

const entry = (index, content = `第 ${index} 条`) => ({ id: `n${index}`, content, title: `第 ${index} 条`, happenedAt: '2025-12-15' });

async function walk(root, { limit, until = 400 } = {}) {
  const pages = [];
  let cursor = null;
  for (let index = 0; index < until; index += 1) {
    const page = await readEntryPage(root, 'ws', { cursor, limit });
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error('游标翻不完');
}

async function rejects(promise, code) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`应该抛 ${code}`);
}

function countingReads(t) {
  const original = fs.promises.open;
  const seen = { bytes: 0 };
  t.mock.method(fs.promises, 'open', async (file, flags) => {
    const handle = await original(file, flags);
    const read = handle.read.bind(handle);
    handle.read = async (...args) => {
      const result = await read(...args);
      seen.bytes += result.bytesRead;
      return result;
    };
    return handle;
  });
  return seen;
}

test('第一页只读到凑满这一页：5000 行文件读的字节数不到整份的 5%，也和第 50 条的末尾同量级', async (t) => {
  const ws = workspace(t);
  const line = (index) => JSON.stringify(entry(index, 'あ'.repeat(200) + `第 ${index} 条`));
  ws.writeLines(Array.from({ length: 5000 }, (_, index) => line(index)));
  const size = fs.statSync(ws.file).size;
  const seen = countingReads(t);
  const first = await readEntryPage(ws.root, 'ws');
  assert.equal(first.entries.length, 50);
  assert.deepEqual(first.entries.map((row) => row.id), Array.from({ length: 50 }, (_, index) => `n${index}`));
  assert.equal(typeof first.nextCursor, 'string');
  assert.equal(first.truncated, false);
  assert.equal(seen.bytes <= size * 0.05, true, `读了 ${seen.bytes} 字节，整份 ${size} 字节`);
  const fiftyLines = Buffer.byteLength(first50(line));
  assert.ok(seen.bytes < fiftyLines * 3, `读了 ${seen.bytes} 字节，50 条才 ${fiftyLines} 字节`);
});

function first50(line) {
  return Array.from({ length: 50 }, (_, index) => `${line(index)}\n`).join('');
}

test('顺着游标翻到头：不重不漏、行号从文件头算、坏行与重复 id 进 skipped', async (t) => {
  const ws = workspace(t);
  const lines = Array.from({ length: 120 }, (_, index) => entry(index));
  lines.splice(10, 0, '这一行不是 JSON', '', JSON.stringify(entry(3)));
  ws.writeLines(lines);
  const pages = await walk(ws.root, { limit: 50 });
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((page) => page.entries.length), [50, 50, 20]);
  assert.equal(pages.at(-1).nextCursor, null);
  const ids = pages.flatMap((page) => page.entries.map((row) => row.id));
  assert.equal(ids.length, 120);
  assert.equal(new Set(ids).size, 120, '跨页不重复（同一页里重复的只认头一行）');
  assert.deepEqual(pages[0].problems.map((problem) => problem.line), [11, 12, 13]);
  assert.equal(pages[0].skipped, 3);
  assert.deepEqual(pages.slice(1).map((page) => page.skipped), [0, 0]);
  assert.equal(typeof pages[0].updatedAt, 'string');
});

test('第 5000 行那一页就 truncated、nextCursor 空；5000 行整好的文件不报太多', async (t) => {
  const ws = workspace(t);
  ws.writeLines(Array.from({ length: 5000 }, (_, index) => entry(index)));
  const exact = await walk(ws.root, { limit: 50 });
  assert.equal(exact.length, 100);
  assert.equal(exact.flatMap((page) => page.entries).length, 5000);
  assert.equal(exact.some((page) => page.truncated), false);

  ws.writeLines(Array.from({ length: 5001 }, (_, index) => entry(index)));
  const pages = await walk(ws.root, { limit: 50 });
  assert.equal(pages.length, 100);
  assert.equal(pages.at(-1).truncated, true);
  assert.equal(pages.at(-1).nextCursor, null);
  assert.equal(pages.at(-1).entries.at(-1).id, 'n4999');
  assert.equal(pages.flatMap((page) => page.entries).length, 5000);
});

test('1000 条短条目：第一页只读到第 50 条那一小段，不读整份', async (t) => {
  const ws = workspace(t);
  const lines = Array.from({ length: 1000 }, (_, index) => JSON.stringify(entry(index, `短内容${index}`)));
  ws.writeLines(lines);
  const size = fs.statSync(ws.file).size;
  const upToFiftieth = Buffer.byteLength(lines.slice(0, 50).join('\n') + '\n');
  const seen = countingReads(t);
  const first = await readEntryPage(ws.root, 'ws');
  assert.equal(first.entries.length, 50);
  assert.equal(seen.bytes <= upToFiftieth + 2 * 4096, true, `读了 ${seen.bytes} 字节，第 50 条末尾在 ${upToFiftieth}`);
  assert.equal(seen.bytes < size / 4, true, `读了 ${seen.bytes} 字节，整份 ${size}`);
});

test('文件末尾那条没换行的超长行只算一行，不报太多', async (t) => {
  const ws = workspace(t);
  ws.write(`${JSON.stringify(entry(0))}\n${'x'.repeat(MAX_LINE_BYTES + 1)}`);
  const page = await readEntryPage(ws.root, 'ws');
  assert.deepEqual(page.entries.map((row) => row.id), ['n0']);
  assert.equal(page.skipped, 1);
  assert.deepEqual(page.problems, [{ line: 2, why: '这一行超过 64 KiB。' }]);
  assert.equal(page.truncated, false);
  assert.equal(page.nextCursor, null);
});

test('超过 64 KiB 的行记进 skipped；跨块切开的行拼得回；BOM 只在偏移 0 认、\\r 去掉', async (t) => {
  const ws = workspace(t);
  const target = { id: 'cross', content: 'い'.repeat(1200) };
  const line = JSON.stringify(target);
  const lineBytes = Buffer.byteLength(`${line}\n`);
  const padLine = (id, count) => `${JSON.stringify({ id, content: 'あ'.repeat(count) })}\n`;
  const full = padLine('p0000', 1990);
  const fullBytes = Buffer.byteLength(full);
  const shortBytes = Buffer.byteLength(padLine('p9999', 0));
  const count = Math.floor((MAX_LINE_BYTES + 1 - lineBytes - shortBytes) / fullBytes);
  const room = MAX_LINE_BYTES + 1 - lineBytes - count * fullBytes - shortBytes;
  const pad = Math.ceil(room / 3);
  assert.ok(count >= 0 && pad >= 0 && pad <= 1990, '这条 padding 摆不出来');
  const filler = `${Array.from({ length: count }, (_, index) => padLine(`p${String(index).padStart(4, '0')}`, 1990)).join('')}${padLine('p9999', pad)}`;
  const start = Buffer.byteLength(filler);
  assert.ok(start < MAX_LINE_BYTES + 1 && start + lineBytes > MAX_LINE_BYTES + 1,
    '这棵树里那条 cross 行得真的跨过 64 KiB + 1 那个边界');
  const long = JSON.stringify({ id: 'huge', content: 'a'.repeat(70 * 1024) });
  ws.write(`\ufeff${JSON.stringify({ id: 'head', content: '雪' })}\r\n${filler}${line}\n`);
  const head = await readEntryPage(ws.root, 'ws', { limit: 200 });
  assert.deepEqual(head.entries.map((row) => row.id).slice(-2), ['p9999', 'cross']);
  assert.equal(head.entries.at(-1).content, target.content);
  assert.deepEqual(head.problems, []);

  ws.write(`\ufeff${long}\n${JSON.stringify({ id: 'after', content: '雪' })}\n`);
  const over = await readEntryPage(ws.root, 'ws');
  assert.deepEqual(over.entries.map((row) => row.id), ['after']);
  assert.equal(over.skipped, 1);
  assert.deepEqual(over.problems, [{ line: 1, why: '这一行超过 64 KiB。' }]);
});

test('16 MiB 那道：翻到字节上界那一页 truncated、nextCursor 空', async (t) => {
  const ws = workspace(t);
  const big = Array.from({ length: 3000 }, (_, index) => (
    `${JSON.stringify({ id: `note-${index}`, content: 'あ'.repeat(2000) })}\n`)).join('');
  assert.ok(Buffer.byteLength(big) > 16 * 1024 * 1024, '这棵树得真比 16 MiB 大');
  ws.write(big);
  const pages = await walk(ws.root, { limit: 200, until: 200 });
  const at = pages.findIndex((page) => page.truncated);
  assert.ok(at > 0, '真翻到了 16 MiB 那一页');
  assert.equal(pages[at].nextCursor, null);
  assert.equal(pages.slice(0, at).every((page) => !page.truncated), true);
  assert.equal(pages.slice(at + 1).length, 0);
});

test('游标带工作区、文件身份、下一行的字节偏移和行号；别的工作区、坏值 ⇒ invalid_cursor', async (t) => {
  const ws = workspace(t);
  ws.writeLines(Array.from({ length: 60 }, (_, index) => entry(index)));
  const first = await readEntryPage(ws.root, 'ws', { limit: 10 });
  const at = decodeCursor(first.nextCursor);
  assert.equal(at.v, 1);
  assert.equal(at.workspace, 'ws');
  assert.equal(at.line, 11);
  assert.equal(typeof at.ino, 'number');
  assert.equal(typeof at.size, 'number');
  assert.equal(typeof at.mtimeMs, 'number');
  assert.equal(at.offset > 0, true);
  const second = await readEntryPage(ws.root, 'ws', { cursor: first.nextCursor, limit: 10 });
  assert.deepEqual(second.entries.map((row) => row.id), Array.from({ length: 10 }, (_, index) => `n${10 + index}`));

  await rejects(readEntryPage(ws.root, 'other', { cursor: first.nextCursor }), 'invalid_cursor');
  for (const cursor of ['不是游标', 'zzz', '', 'e30']) {
    await rejects(readEntryPage(ws.root, 'ws', { cursor }), 'invalid_cursor');
  }
  const negative = Buffer.from(JSON.stringify({ ...at, line: 0 })).toString('base64url');
  await rejects(readEntryPage(ws.root, 'ws', { cursor: negative }), 'invalid_cursor');
  const bigIno = Buffer.from(JSON.stringify({ ...at, ino: 2 ** 60 })).toString('base64url');
  await rejects(readEntryPage(ws.root, 'ws', { cursor: bigIno }), 'snapshot_changed');
});

test('翻页途中整份重写（改名换 ino）或不在了 ⇒ snapshot_changed；不跟着读新那一份', async (t) => {
  if (process.platform === 'win32') return;
  const ws = workspace(t);
  ws.writeLines(Array.from({ length: 60 }, (_, index) => entry(index)));
  const first = await readEntryPage(ws.root, 'ws', { limit: 10 });
  const next = ws.file;
  fs.writeFileSync(`${next}.tmp`, Array.from({ length: 60 }, (_, index) => `${JSON.stringify(entry(index))}\n`).join(''));
  fs.renameSync(`${next}.tmp`, next);
  const error = await rejects(readEntryPage(ws.root, 'ws', { cursor: first.nextCursor }), 'snapshot_changed');
  assert.ok(!JSON.stringify(error.message).includes(ws.root), '人话里不带绝对路径');

  const gone = workspace(t);
  gone.writeLines(Array.from({ length: 60 }, (_, index) => entry(index)));
  const start = await readEntryPage(gone.root, 'ws', { limit: 10 });
  fs.rmSync(gone.file);
  await rejects(readEntryPage(gone.root, 'ws', { cursor: start.nextCursor }), 'snapshot_changed');
});

test('links 原样回（这一页判不了别的页有没有那条）；同一页里重复的 id 只认头一行', async (t) => {
  const ws = workspace(t);
  ws.writeLines([
    { ...entry(0), links: [{ to: 'n99', why: '后面那页的' }, { to: 'gone', why: '不在的' }] },
    entry(0),
    entry(1),
  ]);
  const page = await readEntryPage(ws.root, 'ws', { limit: 10 });
  assert.deepEqual(page.entries.map((row) => row.id), ['n0', 'n1']);
  assert.deepEqual(page.entries[0].links, [{ to: 'n99', why: '后面那页的' }, { to: 'gone', why: '不在的' }]);
  assert.equal(page.skipped, 1);
  assert.deepEqual(page.problems, [{ line: 2, why: 'id 和前面某一行重复了，只认头一行。' }]);
});

test('文件不在 / 读不了：第一页照旧 200 空；带游标那页读不了算读失败（不装成空）', async (t) => {
  const ws = workspace(t);
  const none = await readEntryPage(ws.root, 'ws');
  assert.deepEqual(none, { entries: [], nextCursor: null, skipped: 0, problems: [], truncated: false, updatedAt: null });
  await rejects(readEntryPage(ws.root, 'ws', { cursor: 'e30' }), 'invalid_cursor');

  ws.writeLines(Array.from({ length: 60 }, (_, index) => entry(index)));
  const first = await readEntryPage(ws.root, 'ws', { limit: 10 });
  fs.rmSync(ws.file);
  await rejects(readEntryPage(ws.root, 'ws', { cursor: first.nextCursor }), 'snapshot_changed');

  if (process.platform === 'win32') return;
  const dark = workspace(t);
  dark.writeLines(Array.from({ length: 10 }, (_, index) => entry(index)));
  const start = await readEntryPage(dark.root, 'ws', { limit: 5 });
  fs.chmodSync(dark.file, 0o000);
  t.after(() => { try { fs.chmodSync(dark.file, 0o600); } catch { /* 目录已经删了 */ } });
  const blank = await readEntryPage(dark.root, 'ws');
  assert.deepEqual(blank.entries, []);
  await assert.rejects(readEntryPage(dark.root, 'ws', { cursor: start.nextCursor }));
});