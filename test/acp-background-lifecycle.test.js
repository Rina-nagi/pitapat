'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const Fixture = require('./acp-background-fixture.cjs');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function tree(r) {
  const parent = path.join(r.root, 'parent.json'), child = path.join(r.root, 'child.json');
  const descendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(child)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`;
  const command = r.command('process-tree', `process.on('SIGTERM',()=>{});require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(parent)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`);
  const task = r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
  await Fixture.until(() => Fixture.readPid(parent) && Fixture.readPid(child), 'actual parent and descendant started');
  const pids = [parent, child].map(file => Fixture.readPid(file));
  for (const pid of pids) assert.equal(alive(pid), true);
  assert.equal(r.ledger().length, 1);
  return { task, pids };
}

for (const ending of ['stop', 'restart', 'new session', 'unexpected process exit']) {
  test(`App后台寿命：${ending}停止整组/整树，旧manager不盖新进程账本`, { timeout: 45000 }, async t => {
    const r = await Fixture.setup(t);
    const { pids } = await tree(r);
    const old = r.runtime.proc;
    const heldAutomaticStart = ending === 'unexpected process exit' ? t.mock.method(r.runtime, 'start', () => {}) : null;
    const closed = once(old, 'close');
    if (ending === 'stop') r.runtime.stop();
    if (ending === 'restart') r.runtime.restart();
    if (ending === 'new session') r.runtime.newSession();
    if (ending === 'unexpected process exit') old.kill('SIGKILL');
    await closed;
    await r.runtime.runner.waitForBackground();
    for (const pid of pids) await Fixture.until(() => !alive(pid), `${ending} descendant ${pid} gone`);
    assert.deepEqual(r.ledger(), []);
    heldAutomaticStart?.mock.restore();
    if (ending !== 'stop') {
      if (!r.runtime.proc) r.runtime.start();
      await Fixture.until(() => r.runtime.proc !== old && r.runtime.runner.startupPhase === 'ready', 'new ACP ready');
      const command = r.command('new-process-task', `console.log('new process owns this');process.stdin.resume();`);
      const task = r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
      assert.equal(r.ledger()[0].id, task.id);
      assert.equal(r.runtime.readBackgroundTasks().tasks.some(entry => entry.taskId === task.id), true);
      r.decode(await r.call('background_stop', { taskId: task.id }));
    }
  });
}

test('App后台寿命：脱组持管道不挂继任MCP，明确失败后可重新起任务且旧账不回盖',
  { timeout: 35000, skip: process.platform === 'win32' }, async t => {
    let escapedPid;
    t.after(() => {
      if (!escapedPid) return;
      try { process.kill(escapedPid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    });
    const r = await Fixture.setup(t);
    const pidFile = path.join(r.root, 'escaped-pipe.json');
    const command = r.detachedPipe(pidFile);
    r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
    escapedPid = await Fixture.until(() => Fixture.readPid(pidFile), 'escaped holder started');
    assert.equal(alive(escapedPid), true);
    const old = r.runtime.proc;
    r.runtime.restart();
    await Fixture.until(() => r.runtime.proc && r.runtime.proc !== old && r.runtime.runner.startupPhase === 'ready', 'replacement ACP ready');
    const client = await r.client();
    try {
      const result = await client.callTool({ name: 'background_list', arguments: {} }, undefined, { timeout: 10000 });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /管道/);
    } finally { await client.close(); }
    await assert.rejects(r.runtime.runner.waitForBackground(), /管道/);
    const failed = r.runtime.proc;
    r.runtime.restart();
    await Fixture.until(() => r.runtime.proc && r.runtime.proc !== failed && r.runtime.runner.startupPhase === 'ready', 'explicit retry ready');
    const task = r.decode(await r.call('background_run', {
      command: r.command('after-pipe-failure', `console.log('new owner');process.stdin.resume();`), waitSeconds: 0,
    }));
    assert.equal(r.ledger()[0].id, task.id);
    process.kill(escapedPid, 'SIGTERM');
    await Fixture.until(() => !alive(escapedPid), 'test-owned escaped holder gone');
    escapedPid = null;
    const listed = r.decode(await r.call('background_list', {}));
    assert.equal(listed.find(entry => entry.id === task.id).status, 'running');
    assert.equal(r.ledger()[0].id, task.id);
    r.decode(await r.call('background_stop', { taskId: task.id }));
  });

test('App后台寿命：只打断当前轮不杀进程，任务和实际stdin仍活着', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  r.configure({ holdBackground: true });
  const command = r.command('abort-keeps-task', `console.log('alive');process.stdin.resume();`);
  const current = r.send('background_run', { command, waitSeconds: 0 });
  await Fixture.until(() => r.rows().some(row => row.kind === 'background-result'), 'background started inside active turn');
  const task = r.decode(r.rows().find(row => row.kind === 'background-result').result);
  const proc = r.runtime.proc;
  r.runtime.abort();
  await current;
  r.configure({});
  assert.equal(r.runtime.proc, proc);
  assert.equal(r.runtime.backgroundTaskCount(), 1);
  const listed = r.decode(await r.call('background_list', {}));
  assert.equal(listed.find(entry => entry.id === task.id).status, 'running');
  r.decode(await r.call('background_stop', { taskId: task.id }));
});
