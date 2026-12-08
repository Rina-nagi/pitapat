'use strict';

// 工作区里那两份外部记忆库文件（条目快照、召回记录）——路径门、四种 state、
// 坏行只回固定人话、读的上限。⛔ 这里的断言不碰回包以外的任何东西：入口是 read* 这几个。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readEntries, readRecalls, readSummary, anyReady } = require('../src/lib/external-memory-files');

const DIRECTORY = path.join('.mousecrew', 'external-memory');
const ENTRY = { id: 'note-1', content: '阿树在聊天里头一回叫小满老公。', title: '头一回叫老公', happenedAt: '2025-12-15' };
const RECALL = { at: '2026-11-18T23:40:00+08:00', message: '还记得我第一次叫你老公吗', surfaced: [{ id: 'note-1', title: '头一回叫老公', why: '叫老公' }] };

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, DIRECTORY);
  const write = (name, lines) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, name), lines.map((line) => (
      typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  };
  return { root, directory, file: (name) => path.join(directory, name), write };
}

test('两份都不在：missing，条目和轮都是空的，stale 不可能真', async (t) => {
  const ws = workspace(t);
  const entries = await readEntries(ws.root, 'ws');
  assert.deepEqual(entries.entries, []);
  assert.equal(entries.truncated, false);
  assert.deepEqual((await readRecalls(ws.root, 50)).rounds, []);
  assert.deepEqual(await readSummary(ws.root), {
    entries: { state: 'missing', updatedAt: null, stale: false },
    recalls: { state: 'missing', updatedAt: null, lastAt: null },
  });
});

test('好行读成内置那套键，没填的照内置默认，links 只留快照里有的', async (t) => {
  const ws = workspace(t);
  ws.write('entries.jsonl', [
    ENTRY,
    { id: 'note-2', content: '雪。', topics: ['季节'], confidence: 0.6, valence: -0.2, links: [{ to: 'note-1', why: '同一天' }, { to: 'gone', why: '不在' }] },
    { id: 'note-3', content: '多说一句', extra: { from: 'basic-memory' } },
  ]);
  const result = await readEntries(ws.root, 'ws');
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.problems, []);
  const [first, second, third] = result.entries;
  assert.deepEqual(first, {
    id: 'note-1', workspaceId: 'ws', content: ENTRY.content, title: '头一回叫老公', focus: null,
    happenedAt: '2025-12-15', type: null, quote: null, quoteChecked: false, source: 'external',
    status: 'current', reviewReason: null, topics: [], valence: null, arousal: null, tension: null,
    confidence: null, links: [], triggers: [], aliases: [], antiTriggers: [], createdAt: null, updatedAt: null,
  });
  assert.deepEqual(second.links, [{ to: 'note-1', why: '同一天' }]);
  assert.deepEqual(second.topics, ['季节']);
  assert.equal(second.confidence, 0.6);
  assert.equal(second.valence, -0.2);
  assert.equal(third.content, '多说一句');
  assert.equal(Object.hasOwn(third, 'extra'), false);
});

test('坏行跳过、skipped 加一，problems 只写固定人话（不带原文、不带 JSON 报错）', async (t) => {
  const ws = workspace(t);
  const secret = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');
  ws.write('entries.jsonl', [
    ENTRY,
    secret,
    '',
    '[1,2]',
    { content: '缺 id' },
    { id: 'x', content: '' },
    { id: 'y', content: 'c', happenedAt: 'x'.repeat(41) },
    { id: 'z', content: 'c', confidence: 2 },
    { id: 'w', content: 'c', links: [{ to: 1, why: 'why' }] },
    { id: 'v', content: 'c', extra: [] },
    { id: 'u', content: 'c', unknown: 1 },
    { id: 'note-1', content: '重复的 id' },
  ]);
  const result = await readEntries(ws.root, 'ws');
  assert.equal(result.entries.length, 1);
  assert.equal(result.skipped, 11);
  assert.equal(result.problems.length, 11);
  for (const problem of result.problems) {
    assert.equal(typeof problem.line, 'number');
    assert.equal(typeof problem.why, 'string');
    assert.ok(!problem.why.includes(secret.slice(0, 8)), 'problems 不带这一行的原文');
    assert.ok(!/Unexpected|JSON at position|SyntaxError/i.test(problem.why), 'problems 不带 JSON.parse 的报错原文');
  }
  assert.deepEqual(result.problems.map((problem) => problem.line), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('一行超过 64 KiB 当坏行；开到 5000 行就停、truncated 真', async (t) => {
  const ws = workspace(t);
  ws.write('entries.jsonl', [{ id: 'big', content: 'a'.repeat(70 * 1024) }, ENTRY]);
  const long = await readEntries(ws.root, 'ws');
  assert.equal(long.entries.length, 1);
  assert.equal(long.skipped, 1);
  assert.equal(long.problems[0].why, '这一行超过 64 KiB。');

  ws.write('entries.jsonl', Array.from({ length: 5001 }, (_, index) => ({ id: `n${index}`, content: `第 ${index} 条` })));
  const many = await readEntries(ws.root, 'ws');
  assert.equal(many.entries.length, 5000);
  assert.equal(many.entries.at(-1).id, 'n4999');
  assert.equal(many.truncated, true);
});

test('召回记录最新的在前、只读最后 200 行、坏行只给固定人话', async (t) => {
  const ws = workspace(t);
  const rounds = Array.from({ length: 210 }, (_, index) => ({
    at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    message: `第 ${index} 句`,
    surfaced: [],
  }));
  ws.write('recalls.jsonl', [...rounds, ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' '), { at: 'x', message: 'bad', surfaced: [] }]);
  const result = await readRecalls(ws.root, 50);
  assert.equal(result.rounds.length, 50);
  assert.equal(result.rounds[0].messageExcerpt, '第 209 句');
  assert.equal(result.rounds.at(-1).messageExcerpt, '第 160 句');
  assert.equal(result.rounds.every((round) => round.mode === 'external'), true);
  // 最后 200 行里两行坏（乱字、at 解析不了），都只给固定人话。
  assert.equal(result.skipped, 2);
  assert.ok(result.problems.every((problem) => !problem.why.includes('BEGIN')));
  // 从末尾往前扫，problems 也是这个顺序。
  assert.deepEqual(result.problems.map((problem) => problem.line), [212, 211]);
});

test('召回一轮的形状：mode / errorCode / why，title 先取记录再取快照，surfaced 与 error 不共存', async (t) => {
  const ws = workspace(t);
  ws.write('entries.jsonl', [{ id: 'note-9', content: '雪', title: '快照里的标题', focus: '冬天' }, ENTRY]);
  ws.write('recalls.jsonl', [
    RECALL,
    { at: '2026-11-18T23:50:00+08:00', message: '天气', surfaced: [], error: '库打不开' },
    { at: '2026-11-18T23:51:00+08:00', message: '坏的', surfaced: [{ id: 'note-9' }], error: '又说错了' },
    { at: '2026-11-18T23:52:00+08:00', message: '快照有', surfaced: [{ id: 'note-9', why: '雪' }], blocked: [{ id: 'note-1', reason: '太远' }], window: 'claude' },
  ]);
  const entries = await readEntries(ws.root, 'ws');
  const { rounds, skipped, problems } = await readRecalls(ws.root, 50, entries.entries);
  assert.equal(rounds.length, 3);
  assert.equal(skipped, 1);
  assert.deepEqual(problems.map((problem) => problem.why), ['出错了 surfaced 却不是空。']);
  const [newest, error, oldest] = rounds;
  assert.equal(newest.windowId, 'claude');
  assert.equal(newest.windowName, 'claude');
  assert.deepEqual(newest.surfaced, [{ entryId: 'note-9', title: '快照里的标题', focus: '冬天', hits: [], why: '雪' }]);
  assert.deepEqual(newest.blocked, [{ entryId: 'note-1', title: '头一回叫老公', reason: 'external', word: null, why: '太远' }]);
  assert.equal(newest.error, null);
  assert.equal(newest.errorCode, null);
  assert.equal(error.error, '库打不开');
  assert.equal(error.errorCode, 'external_error');
  assert.deepEqual(error.surfaced, []);
  assert.deepEqual(oldest.surfaced, [{
    entryId: 'note-1', title: '头一回叫老公', focus: null, hits: [], why: '叫老公',
  }]);
  assert.equal(typeof newest.id, 'string');
  assert.notEqual(newest.id, oldest.id);
});

test('同一行内容一样的轮各自有号：内容摘要打头，重复的加序号', async (t) => {
  const ws = workspace(t);
  ws.write('recalls.jsonl', [RECALL, RECALL]);
  const { rounds } = await readRecalls(ws.root, 50);
  assert.equal(rounds.length, 2);
  assert.match(rounds[0].id, /^[0-9a-f]{12}$/);
  assert.equal(rounds[1].id, `${rounds[0].id}-2`);
});

test('.mousecrew / external-memory 是链接、不是目录、不在原处 ⇒ refused，⛔ 读', async (t) => {
  const outside = workspace(t);
  outside.write('entries.jsonl', [ENTRY]);
  const ws = workspace(t);
  fs.mkdirSync(path.join(ws.root, '.mousecrew'), { recursive: true });
  fs.symlinkSync(outside.directory, path.join(ws.root, DIRECTORY));
  assert.equal((await readEntries(ws.root, 'ws')).entries.length, 0);
  assert.deepEqual(await readSummary(ws.root), {
    entries: { state: 'refused', updatedAt: null, stale: false },
    recalls: { state: 'refused', updatedAt: null, lastAt: null },
  });

  const plain = workspace(t);
  fs.mkdirSync(path.join(plain.root, '.mousecrew'), { recursive: true });
  fs.writeFileSync(path.join(plain.root, DIRECTORY), 'not a directory');
  assert.equal((await readEntries(plain.root, 'ws')).entries.length, 0);
  assert.equal((await readSummary(plain.root)).entries.state, 'refused');

  const linked = workspace(t);
  fs.mkdirSync(linked.directory, { recursive: true });
  fs.writeFileSync(outside.file('entries.jsonl'), JSON.stringify(ENTRY));
  fs.symlinkSync(outside.file('entries.jsonl'), linked.file('entries.jsonl'));
  assert.equal((await readEntries(linked.root, 'ws')).entries.length, 0);
  assert.equal((await readSummary(linked.root)).entries.state, 'refused');
});

test('读不了（chmod 000）⇒ unreadable，⛔ 读', { skip: process.platform === 'win32' }, async (t) => {
  const ws = workspace(t);
  ws.write('entries.jsonl', [ENTRY]);
  fs.chmodSync(ws.file('entries.jsonl'), 0o000);
  t.after(() => { try { fs.chmodSync(ws.file('entries.jsonl'), 0o600); } catch { /* 已经跟着目录删了 */ } });
  assert.equal((await readSummary(ws.root)).entries.state, 'unreadable');
  assert.equal((await readEntries(ws.root, 'ws')).entries.length, 0);
});

test('stale：召回最后一轮比条目快照晚 30 分钟以上才算', async (t) => {
  const ws = workspace(t);
  ws.write('entries.jsonl', [ENTRY]);
  const early = '2026-11-18T23:00:00+08:00';
  fs.utimesSync(ws.file('entries.jsonl'), new Date(early), new Date(early));
  ws.write('recalls.jsonl', [{ ...RECALL, at: '2026-11-18T23:29:00+08:00' }]);
  assert.equal((await readSummary(ws.root)).entries.stale, false);
  ws.write('recalls.jsonl', [{ ...RECALL, at: '2026-11-18T23:31:00+08:00' }]);
  assert.equal((await readSummary(ws.root)).entries.stale, true);
  assert.equal((await readSummary(ws.root)).recalls.lastAt, '2026-11-18T23:31:00+08:00');
});

test('接入完成那道门：两份里任何一份过了门、是普通文件、不空', async (t) => {
  const ws = workspace(t);
  assert.equal(anyReady(ws.root), false);
  fs.mkdirSync(ws.directory, { recursive: true });
  fs.writeFileSync(ws.file('entries.jsonl'), '');
  assert.equal(anyReady(ws.root), false, '空的还不算');
  fs.writeFileSync(ws.file('entries.jsonl'), '\n');
  assert.equal(anyReady(ws.root), true);
  fs.rmSync(ws.file('entries.jsonl'));
  fs.writeFileSync(ws.file('recalls.jsonl'), `${JSON.stringify(RECALL)}\n`);
  assert.equal(anyReady(ws.root), true, '召回记录一份在也算');
  fs.rmSync(ws.file('recalls.jsonl'));
  fs.symlinkSync(path.join(ws.root, 'nothing'), ws.file('entries.jsonl'));
  assert.equal(anyReady(ws.root), false, '链接不算');
});
test('开头的 UTF-8 BOM 和行尾 \\r 照样读；16 MiB 那道上限也停得住', async (t) => {
  const ws = workspace(t);
  fs.mkdirSync(ws.directory, { recursive: true });
  fs.writeFileSync(ws.file('entries.jsonl'), `\ufeff${JSON.stringify(ENTRY)}\r\n${JSON.stringify({ id: 'note-2', content: '雪' })}\r\n`);
  const bom = await readEntries(ws.root, 'ws');
  assert.deepEqual(bom.entries.map((entry) => entry.id), ['note-1', 'note-2']);
  assert.equal(bom.skipped, 0);
  assert.deepEqual(bom.problems, []);

  // 每一行都合规（content 正好 2000 个汉字，约 6 KB），凑到 16 MiB 以上。
  const big = Array.from({ length: 3000 }, (_, index) => (
    `${JSON.stringify({ id: `note-${index}`, content: 'あ'.repeat(2000) })}\n`)).join('');
  assert.ok(Buffer.byteLength(big) > 16 * 1024 * 1024, '这棵树得真比 16 MiB 大');
  fs.writeFileSync(ws.file('entries.jsonl'), big);
  const truncated = await readEntries(ws.root, 'ws');
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.entries.length > 0 && truncated.entries.length <= 5000);
  assert.equal(truncated.skipped, 0, '被字节上限切在半路的那一行不当坏行报');
});
