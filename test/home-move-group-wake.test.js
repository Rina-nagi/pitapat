'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { family, group, groups } = require('./home-move-fixture.cjs');

const SCRIPT = `const fs = require('node:fs');
const readline = require('node:readline');
const id = process.argv[1], session_id = require('node:crypto').randomUUID();
let active = false;
const say = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const event = JSON.parse(line);
  if (event.type === 'control_request') {
    say({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: {} } });
    return;
  }
  if (event.type !== 'user') return;
  fs.appendFileSync(id + '.stdin', line + '\\n');
  if (!active) { active = true; say({ type: 'system', subtype: 'init', session_id, model: 'fixture' }); }
  say({ ...event, isReplay: true, session_id });
  fs.writeFileSync(id + '.ready', 'ready');
});
setInterval(() => {
  if (active && fs.existsSync(id + '.release')) {
    active = false;
    say({ type: 'result', session_id, result: '完成', num_turns: 1, is_error: false });
  }
}, 10);`;

async function until(predicate, label) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('真 AgentManager 和能接插话的进程：搬入旧 @、补历史不插话，不多起一轮', async t => {
  const h = await family(t, { member: {
    ownAgent: { runner: 'claude', cliCommand: 'first', claudeHome: path.join(process.env.HOME, 'fake-first') },
    agents: [{ id: 'other-window', displayName: '另一个窗', workspace: 'seat', transport: 'local', runner: 'claude',
      cliCommand: 'second', claudeHome: path.join(process.env.HOME, 'fake-second'), localMcp: false,
      homeIdentity: { id: 'other-home-window', name: '另一个家窗', aliases: [] } }],
  } });
  const manager = h.peer.ctx.manager;
  manager.deps.spawn = (command, args, options) => {
    assert.ok(['first', 'second'].includes(command), `unexpected brain command ${command}`);
    return spawn(process.execPath, ['-e', SCRIPT, command], options);
  };
  const first = manager.runtime('member-window'), second = manager.runtime('other-window');
  const active = [first.send('第一扇原来的工作', { source: 'dm', caller: 'dm' }), second.send('第二扇原来的工作', { source: 'dm', caller: 'dm' })];
  for (const pending of active) pending.catch(() => {});
  await until(() => first.canInterject({ caller: 'dm' }) && second.canInterject({ caller: 'dm' }), '两个真进程都已收下开头并能接插话');
  const control = first.interject('插话正对照', { source: 'dm', caller: 'dm' });
  assert.ok(control); await control;
  const inputs = () => ['first', 'second'].map(id => fs.readFileSync(path.join(h.peer.root, `${id}.stdin`), 'utf8'));
  assert.ok(inputs()[0].includes('插话正对照'), '正对照真的写进正在运行的同一个进程');
  const before = inputs();
  group(h.peer, '@搬家窗 @另一个家窗 旧的叫醒消息', '2026-01-01T00:00:00.000Z', {
    sender: 'human', displayName: '她', mentions: [
      { id: 'home-window', mouseTarget: false }, { id: 'other-home-window', mouseTarget: false }],
  });
  group(h.peer, '另一条旧的叫醒消息', '2026-01-02T00:00:00.000Z', {
    sender: 'human', mentions: [{ id: 'other-home-window', mouseTarget: false }],
  });
  fs.writeFileSync(path.join(h.peer.root, 'second.release'), 'release');
  await active[1];
  const request = h.move.request;
  let freshSent = false;
  h.move.request = async (...args) => {
    const result = await request(...args);
    if (args[2] === '/api/home-move/group/import' && !freshSent) {
      freshSent = true;
      const name = h.home.ctx.manager.get('other-home-window').displayName;
      const fresh = await h.home.request('POST', '/api/group/chat', { message: `@${name} fresh-positive-control`, sender: 'human' });
      assert.equal(fresh.status, 200);
      await until(() => inputs()[1].includes('fresh-positive-control'), '搬到一半的普通新消息真的抵达指定窗口 stdin');
    }
    return result;
  };
  await groups(h).run();
  const afterFresh = inputs();
  assert.equal(afterFresh[0], before[0], '没有一扇窗被叫醒：正在运行那扇没被旧消息插话');
  assert.equal(afterFresh[1].trim().split('\n').length, before[1].trim().split('\n').length + 1,
    '没有一扇窗被叫醒：另一扇只收搬到一半的普通新消息');
  assert.ok(afterFresh.every(text => !text.includes('旧的叫醒消息')), '没有一扇窗被叫醒：迁入的旧消息没有进入 stdin');
  const history = await h.home.request('GET', '/api/group/history?limit=200&paged=1');
  assert.equal(history.status, 200);
  h.peer.ctx.homeBridge.inbox.history(history.body.messages);
  await h.peer.ctx.homeBridge.inbox.queue;
  await h.peer.ctx.homeBridge.delivery.tick();
  assert.deepEqual(inputs(), afterFresh, '没有一扇窗被叫醒：补历史也没多一个字');
  for (const id of ['first', 'second']) fs.writeFileSync(path.join(h.peer.root, `${id}.release`), 'release');
  await Promise.all(active);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(inputs(), afterFresh, '没有一扇窗被叫醒：原轮结束也没多起一轮');
});
