'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const Fixture = require('./acp-background-fixture.cjs');

for (const state of ['active turn', 'session change']) {
  test(`App后台并发：任务完成×${state}，原队列不抢轮且换完仍可读日志`, { timeout: 30000 }, async t => {
    const r = await Fixture.setup(t);
    const release = path.join(r.root, 'release-completion');
    const command = r.command('controlled-completion', `const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);console.log('final output');}},10);`);
    if (state === 'active turn') r.configure({ holdBackground: true });
    const sending = r.send('background_run', { command, waitSeconds: 0 });
    await Fixture.until(() => r.rows().some(row => row.kind === 'background-result'), 'actual tool result');
    const task = r.decode(r.rows().find(row => row.kind === 'background-result').result);
    if (state === 'session change') await sending;
    let token;
    if (state === 'session change') r.runtime.on('background-task', event => {
      if (event.action === 'finished' && event.taskId === task.id) token = r.runtime.beginSessionChange();
    });
    const before = r.prompts().length;
    fs.writeFileSync(release, 'finish');
    await Fixture.until(() => r.runtime.backgroundTaskCount() === 0 && r.runtime.queue.length > 0, 'completion held in original queue');
    assert.equal(r.prompts().length, before);
    assert.deepEqual(r.ledger(), []);
    if (state === 'active turn') {
      r.configure({});
      r.runtime.proc.stdin.write(JSON.stringify({ method: 'fixture/finish' }) + '\n');
      await sending;
    } else {
      assert.equal(typeof token, 'symbol', 'session lock acquired at the real completion publication boundary');
      await r.runtime.send('write the handoff', { source: 'background', caller: 'wash', showReply: true, sessionChangeToken: token });
      assert.equal(r.prompts().length, before + 1);
      assert.equal(r.prompts().at(-1).value.params.prompt[0].text.includes('Background tasks finished:'), false);
      r.runtime.newSession(token);
      assert.equal(r.runtime.endSessionChange(token), true);
    }
    await Fixture.until(() => r.prompts().some(row => row.value.params.prompt[0].text.includes('Background tasks finished:')) && r.runtime.state === 'idle', 'actual completion wake stdin');
    const wake = r.prompts().find(row => row.value.params.prompt[0].text.includes('Background tasks finished:')).value.params.prompt[0].text;
    assert.match(wake, new RegExp(task.id));
    if (state === 'session change') {
      assert.match(wake, /background_output no longer has it/);
      assert.equal(wake.includes(task.logPath), true);
    }
    assert.match(fs.readFileSync(task.logPath, 'utf8'), /final output/);
  });
}

test('App后台并发：窗口正在停×在途run，HTTP返回后没有新起或残留进程', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  const pidFile = path.join(r.root, 'inflight-pid.json');
  const command = r.command('inflight-run', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({pid:process.pid}));process.stdin.resume();`);
  const client = await r.client();
  t.after(() => client.close());
  const running = client.callTool({ name: 'background_run', arguments: { command, waitSeconds: 30 } });
  const pid = await Fixture.until(() => Fixture.readPid(pidFile), 'in-flight run really spawned');
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.equal(r.ledger().length, 1);
  const closed = once(r.runtime.proc, 'close');
  r.runtime.stop();
  await closed;
  await r.runtime.runner.waitForBackground();
  const result = r.decode(await running);
  assert.notEqual(result.status, 'running');
  await Fixture.until(() => {
    try { process.kill(pid, 0); return false; } catch (error) {
      assert.equal(error.code, 'ESRCH');
      return true;
    }
  }, 'in-flight run process actually gone');
  assert.deepEqual(r.ledger(), []);
  assert.equal(r.runtime.proc, null);
});
