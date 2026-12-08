'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pair, addSide, until, ITEM } = require('./home-memory-fixture.cjs');
const { piRpc } = require('./fixtures/pi-fixture');
const { PREFIX, ASK, library, calls, rounds, chat } = require('./home-memory-recall-fixture.cjs');

test('家里零条目时正常递这一轮、不带块；加了以后下一句才带块和家日志', async t => {
  const { home, peer, scope } = await pair(t);
  const empty = await chat(home, peer, ASK);
  assert.ok(!empty.includes(PREFIX));
  assert.equal(calls(home), 1);
  assert.equal(rounds(home, scope).length, 0);
  const client = await peer.client('member');
  assert.equal((await client.callTool({ name: 'memory_add', arguments: ITEM })).isError, undefined);
  assert.ok((await chat(home, peer, ASK)).includes(PREFIX));
  assert.equal(calls(home), 2);
  assert.equal(rounds(home, scope).length, 1);
});

test('C002家挂住不回：2000ms总预算后照起一轮、不带块，家看到连接真断', async t => {
  const { home, peer, scope } = await pair(t);
  const client = await peer.client('member');
  assert.equal((await client.callTool({ name: 'memory_add', arguments: ITEM })).isError, undefined);
  let response, requestedAt, dispatchedAt, closed = false;
  home.intercept = (req, res) => {
    if (!req.url.endsWith('/memory/recall')) return false;
    response = res;
    requestedAt = performance.now();
    res.once('close', () => { closed = true; });
    return true;
  };
  const send = peer.ctx.manager.sendBackgroundMessage.bind(peer.ctx.manager);
  t.mock.method(peer.ctx.manager, 'sendBackgroundMessage', (...args) => {
    dispatchedAt = performance.now();
    return send(...args);
  });
  const prompt = await chat(home, peer, ASK);
  await until(() => closed, 'home recall TCP connection closes');
  assert.ok(response.destroyed);
  assert.ok(dispatchedAt - requestedAt >= 1700 && dispatchedAt - requestedAt < 4000,
    `recall budget observed ${dispatchedAt - requestedAt}ms`);
  assert.ok(!prompt.includes(PREFIX));
  assert.equal(rounds(home, scope).length, 0);
  assert.equal(library(peer).list({ partition: '', workspaceId: 'seat' }).length, 0);
  assert.ok(peer.ctx.logbook.query({ limit: 50 }).entries.some(row => row.text.includes('home_unreachable')));
});

