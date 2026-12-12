'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Fixture = require('./acp-background-fixture.cjs');

async function answer(r, name, args, decision, expected) {
  const pending = r.call(name, args);
  let completed = false;
  pending.then(() => { completed = true; }, () => { completed = true; });
  await Fixture.until(() => r.runtime.pendingApprovals.size || completed, `${name} approval`);
  const card = [...r.runtime.pendingApprovals.values()][0];
  assert.ok(card, `${name}必须等原生批准卡回答，不能先执行完`);
  assert.equal(card.tool, name);
  const shown = JSON.parse(card.input);
  assert.equal(String(shown.command || shown.text).includes(expected), true);
  if (args.taskId) assert.equal(shown.taskId, args.taskId);
  assert.equal(r.runtime.answerApproval(card.requestId, decision).ok, true);
  return pending;
}

for (const provider of ['kiro', 'antigravity']) test(`App后台批准：${provider} ask的run/input真出卡，读/列/停免批`, { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t, { provider, permissions: 'ask' });
  const inputFile = path.join(r.root, 'actual-input.txt');
  const command = r.command('stdin', `process.stdin.on('data',chunk=>require('node:fs').appendFileSync(${JSON.stringify(inputFile)},chunk));process.stdin.resume();`);
  const started = r.decode(await answer(r, 'background_run', { command, waitSeconds: 0 }, 'allow', command));
  assert.equal(started.status, 'running');
  const list = r.decode(await r.call('background_list', {}));
  assert.equal(list[0].id, started.id);
  assert.equal(r.runtime.pendingApprovals.size, 0);
  r.decode(await r.call('background_output', { taskId: started.id }));
  assert.equal(r.runtime.pendingApprovals.size, 0);
  r.decode(await answer(r, 'background_input', { taskId: started.id, text: 'approved-input\n' }, 'allow', 'approved-input'));
  await Fixture.until(() => fs.existsSync(inputFile) && fs.readFileSync(inputFile, 'utf8') === 'approved-input\n', 'actual stdin written');
  assert.equal(fs.readFileSync(inputFile, 'utf8'), 'approved-input\n');
  const denied = await answer(r, 'background_input', { taskId: started.id, text: 'must-not-write\n' }, 'deny', 'must-not-write');
  assert.equal(denied.isError, true);
  r.decode(await r.call('background_stop', { taskId: started.id }));
  await Fixture.until(() => r.runtime.backgroundTaskCount() === 0, 'stopped task');
  assert.equal(r.runtime.pendingApprovals.size, 0);
  assert.equal(fs.readFileSync(inputFile, 'utf8'), 'approved-input\n');
  assert.equal(r.rows().filter(row => row.kind === 'background-permission').length, 6);
});

test('App后台批准：never的run/input不出卡且命令和输入都实际执行', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t, { permissions: 'never' });
  const inputFile = path.join(r.root, 'never-input.txt');
  const command = r.command('never-stdin', `process.stdin.on('data',chunk=>require('node:fs').appendFileSync(${JSON.stringify(inputFile)},chunk));process.stdin.resume();`);
  const started = r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
  r.decode(await r.call('background_input', { taskId: started.id, text: 'never-allowed', close: true }));
  await Fixture.until(() => fs.existsSync(inputFile) && r.runtime.backgroundTaskCount() === 0, 'never task exited');
  assert.equal(fs.readFileSync(inputFile, 'utf8'), 'never-allowed');
  assert.equal(r.runtime.pendingApprovals.size, 0);
  assert.equal(r.rows().filter(row => row.kind === 'background-permission').length, 0);
});
