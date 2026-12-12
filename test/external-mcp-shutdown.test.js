'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { AgentManager } = require('../src/lib/agent-manager');
const installExternalMcp = require('../src/lib/external-mcp-mount');
const { fixture } = require('./fixtures/external-mcp-harness.cjs');

async function shutdownFixture(t) {
  const h = await fixture(t);
  const logs = [];
  const manager = new AgentManager([h.cfg], {
    dataDir: h.root, scopedTokens: h.scopedTokens,
    logbook: { append: row => logs.push(row) },
  });
  const external = installExternalMcp(express(), {
    config: { tokenFile: path.join(h.root, 'auth.json') },
    manager, scopedTokens: h.scopedTokens, requireToken() {},
  });
  h.cleanups.push(external.hub.close.bind(external.hub));
  return { manager, external, logs };
}

test('后台退出：收树在六秒内才完成，destroyAll 等到它才回', async t => {
  const { manager, external, logs } = await shutdownFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish;
  const close = t.mock.method(external.hub, 'close', () => new Promise(resolve => { finish = resolve; }));
  let notified = false;
  manager.on('manager:destroy', () => { notified = true; });
  let done = false;
  const pending = manager.destroyAll().then(() => { done = true; });
  assert.equal(notified, true, '既有监听者仍先收到销毁通知');
  assert.equal(close.mock.callCount(), 1, '生产挂载层接到了销毁通知');
  t.mock.timers.tick(5999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  finish();
  await pending;
  assert.equal(done, true);
  assert.deepEqual(logs, []);
});

test('后台退出：收尾永不完成，六秒上限到了照回并记没收完的那份', async t => {
  const { manager, external, logs } = await shutdownFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(external.hub, 'close', () => new Promise(() => {}));
  let done = false;
  const pending = manager.destroyAll().then(() => { done = true; });
  t.mock.timers.tick(5999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, true, '六秒上限到了必须先确认已回，不能挂在await上');
  await pending;
  assert.ok(logs.some(row => row.level === 'warn' && row.text.includes('6 秒') && row.text.includes('外部 MCP 中转')));
});
