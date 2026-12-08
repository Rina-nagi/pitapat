'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { replaceWithHeader } = require('../src/lib/handoff-file');
const finishHandoffEntries = require('../src/lib/handoff-memory-entries');
const { pair, until, ITEM, QUOTE } = require('./home-memory-fixture.cjs');

const LOCAL = { partition: '', workspaceId: 'seat' };
const library = h => h.ctx.manager.deps.getMemory();
const warnings = peer => peer.ctx.logbook.query({ limit: 100 }).entries
  .filter(row => row.kind === 'handoff-memory-entries');

function handoff(peer, item) {
  const file = path.join(peer.root, 'entries.md');
  const body = `\x60\x60\x60json\n${JSON.stringify([item])}\n\x60\x60\x60`;
  fs.writeFileSync(file, body);
  replaceWithHeader(fs, file, body, { sessionNumber: 1, startedAt: Date.now(),
    endedAt: Date.now(), recordPath: 'fixture.jsonl' });
  finishHandoffEntries(peer.ctx.manager, peer.ctx.manager.get('member'), fs, file, true);
}

test('真实家交接异步写入；只有家本机同名工作区有的引文不能混过家窗核引文', async t => {
  const { home, peer, scope } = await pair(t);
  const own = library(peer);
  const nativeQuote = '我在柏树下捡到了蓝色陶片。';
  home.ctx.store.msg.insert.run('dm-local-home', 'user', nativeQuote, new Date().toISOString(), '{}');
  home.ctx.store.msg.insert.run('dm-local-home', 'user', QUOTE, new Date().toISOString(), '{}');
  home.backfill();
  assert.ok(home.ctx.conversationArchive.exportFor({ workspace: 'seat' }).some(row => row.content === nativeQuote));
  t.mock.method(own, 'write', () => assert.fail('住家交接不能写成员本机'));
  t.mock.method(own, 'rescanTriggers', () => assert.fail('住家交接不能扫成员本机'));
  handoff(peer, ITEM);
  assert.equal(library(home).list(scope).length, 0, '换窗调用方不等网络写入');
  await until(() => library(home).list(scope).length === 1, 'deferred home handoff write');
  assert.equal(own.list(LOCAL).length, 0);
  handoff(peer, { title: '蓝色陶片', content: '她捡到了蓝色陶片，想把它留给后来见到的朋友。',
    quote: nativeQuote, triggers: ['蓝色陶片'] });
  await until(() => warnings(peer).length || library(home).list(scope).length > 1, 'authoritative quote decision');
  assert.equal(library(home).list(scope).length, 1, '家里本机同名工作区那句不能被放过');
  assert.match(warnings(peer)[0].text, /quote_not_found/);
  assert.equal(own.list(LOCAL).length, 0);
  assert.equal(warnings(peer).length, 1);
  assert.ok(!warnings(peer)[0].text.includes(nativeQuote));
});

for (const status of [403, 503]) test(`家交接回${status}只warn一次，不写也不扫成员本机`, async t => {
  const { home, peer, scope } = await pair(t);
  const own = library(peer);
  t.mock.method(own, 'write', () => assert.fail('家失败不能改写本机'));
  t.mock.method(own, 'rescanTriggers', () => assert.fail('家失败不能扫本机'));
  home.intercept = (req, res) => {
    if (!req.url.endsWith('/memory/add')) return false;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'fixture_failure' }));
    return true;
  };
  handoff(peer, ITEM);
  await until(() => warnings(peer).length, 'home handoff failure warning');
  const code = status === 403 ? 'home_rejected' : 'home_unreachable';
  assert.equal(warnings(peer).length, 1);
  assert.ok(warnings(peer)[0].text.includes(code));
  assert.equal(library(home).list(scope).length, 0);
  assert.equal(own.list(LOCAL).length, 0);
});
