'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Fixture = require('./acp-background-fixture.cjs');
const BackgroundTools = require('../kit/core/background/BackgroundTools');
const backgroundExtension = require('../kit/pi/background');

for (const provider of ['kiro', 'antigravity']) test(`App后台工具：${provider}真实ACP进程读到的五份定义与pi完全一致`, { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t, { provider });
  const result = await r.call();
  const pi = [];
  backgroundExtension({ registerFlag() {}, on() {}, registerTool: tool => pi.push(tool) });
  assert.deepEqual(result.tools, pi.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })));
  assert.equal(result.tools.length, 5);
  assert.deepEqual(pi.map(({ execute, ...tool }) => tool), BackgroundTools.definitions);
  const cfg = r.runtime.cfg;
  const prompt = require('../src/lib/runners/system-prompt').buildAcpSystemPrompt(cfg);
  for (const tool of result.tools) assert.equal(prompt.includes(tool.name), true);
  assert.match(prompt, /不要用 shell 的 &.*App 看不见.*跑完叫不醒你.*窗口闲置/);
  const McpConfig = require('../src/lib/McpConfig');
  const mcp = new McpConfig(cfg, { processAccess: { token: 'fixture-copy' } });
  assert.equal(mcp.acp(true).some(server => server.name === 'mousecrew_background'), false);
});

test('App后台任务：实际命令记原账、阻闲置和归档，完成排队叫醒的实际stdin带任务号', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  const marker = require('node:path').join(r.root, 'release');
  const command = r.command('wait-release', `const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(marker)})){clearInterval(timer);console.log('finished');}},10);`);
  const timing = { turnIdleMs: r.runtime.cfg.turnIdleMs, turnHardMs: r.runtime.cfg.turnHardMs, idleTimeoutMs: r.runtime.cfg.idleTimeoutMs };
  Object.assign(r.runtime.cfg, { turnIdleMs: 50, turnHardMs: 100, idleTimeoutMs: 50 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const proc = r.runtime.proc;
  try {
    started = r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
    t.mock.timers.tick(200);
    assert.equal(r.runtime.proc, proc);
    assert.equal(r.runtime.state, 'idle');
    assert.equal(fs.readFileSync(started.logPath, 'utf8'), '');
  } finally {
    Object.assign(r.runtime.cfg, timing);
    t.mock.timers.reset();
  }
  assert.equal(started.status, 'running');
  assert.equal(r.ledger()[0].id, started.id);
  assert.equal(r.ledger()[0].pid > 1, true);
  const snapshot = r.runtime.readBackgroundTasks();
  assert.deepEqual(snapshot.tasks.map(task => task.taskId), [started.id]);
  assert.equal(r.runtime.backgroundTaskCount(), 1);
  assert.equal(r.runtime.canArchive(), false);
  assert.equal(r.runtime.canArchive({ backgroundTasks: false }), true);
  const before = r.prompts().length;
  fs.writeFileSync(marker, 'release');
  await Fixture.until(() => r.prompts().length > before && r.runtime.state === 'idle', 'completion wake turn');
  const wake = r.prompts().slice(before);
  assert.equal(wake.length, 1);
  assert.match(wake[0].value.params.prompt[0].text, new RegExp(started.id));
  assert.match(wake[0].value.params.prompt[0].text, /background_output/);
  assert.equal(r.runtime.backgroundTaskCount(), 0);
  assert.deepEqual(r.ledger(), []);
  assert.match(fs.readFileSync(started.logPath, 'utf8'), /finished/);
});

test('App后台任务：轮还没完先读最终输出，排着的完成叫醒不再发', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  r.configure({ holdBackground: true });
  const command = r.command('quick-exit', `console.log('finished once');`);
  const sending = r.send('background_run', { command, waitSeconds: 0 });
  await Fixture.until(() => r.rows().some(row => row.kind === 'background-result'), 'run result inside busy turn');
  const task = r.decode(r.rows().find(row => row.kind === 'background-result').result);
  await Fixture.until(() => r.runtime.backgroundTaskCount() === 0 && r.runtime.queue.length > 0, 'completion queued behind active turn');
  const client = await r.client();
  const output = await client.callTool({ name: 'background_output', arguments: { taskId: task.id } });
  await client.close();
  assert.match(r.decode(output).output, /finished once/);
  const before = r.prompts().length;
  r.configure({});
  r.runtime.proc.stdin.write(JSON.stringify({ method: 'fixture/finish' }) + '\n');
  await sending;
  await Fixture.until(() => r.runtime.queue.length === 0 && r.runtime.state === 'idle', 'read wake skipped');
  assert.equal(r.prompts().length, before);
});

test('App后台任务：真实副窗强制换会话开场持greeting锁仍可起命令', { timeout: 30000 }, async t => {
  const side = { parent: 'main', parentThread: '主线', branch: '分支 · 后台开场', collected: false };
  const r = await Fixture.setup(t, { side });
  const marker = require('node:path').join(r.root, 'greeting-ran');
  const command = r.command('greeting-background', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');process.stdin.resume();`);
  r.configure({ promptBackground: { name: 'background_run', arguments: { command, waitSeconds: 0 } }, holdBackground: true });
  assert.deepEqual(r.runtime.rotate({ force: true }), { queued: false, rotating: true });
  const row = await Fixture.until(() => r.rows().find(entry => entry.kind === 'background-result'), 'real greeting MCP result');
  assert.equal(r.runtime.sessionChangeActive, true);
  assert.equal(r.runtime.sessionChangeIsGreeting, true);
  assert.match(r.prompts().at(-1).value.params.prompt[0].text, /副窗/);
  const task = r.decode(row.result);
  await Fixture.until(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === 'ran', 'greeting command actually executed');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
  assert.equal(r.ledger()[0].id, task.id);
  assert.equal(r.runtime.backgroundTaskCount(), 1);
  r.configure({});
  r.runtime.proc.stdin.write(JSON.stringify({ method: 'fixture/finish' }) + '\n');
  await Fixture.until(() => !r.runtime.sessionChangeActive && r.runtime.state === 'idle', 'greeting released its hold');
  r.decode(await r.call('background_stop', { taskId: task.id }));
});

test('App后台任务：现问换会话、pgrep和非法参数，拒绝时没有任务或副作用', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  const file = require('node:path').join(r.root, 'must-not-run');
  const command = r.command('write-on-start', `require('node:fs').writeFileSync(${JSON.stringify(file)},'ran');`);
  r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
  await Fixture.until(() => r.runtime.backgroundTaskCount() === 0 && fs.existsSync(file)
    && fs.readFileSync(file, 'utf8') === 'ran', 'positive command actually finished');
  assert.equal(fs.readFileSync(file, 'utf8'), 'ran');
  fs.unlinkSync(file);
  await Fixture.until(() => r.runtime.canBeginSessionChange(), 'idle for session change');
  const client = await r.client();
  const token = r.runtime.beginSessionChange();
  assert.equal(typeof token, 'symbol');
  try {
    const result = await client.callTool({ name: 'background_run', arguments: { command, waitSeconds: 0 } });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '正在换新会话，这一轮不能起后台任务；要跑的写进交接，换完新会话再起。background_run 已拦下，别换工具重试。');
  } finally { r.runtime.endSessionChange(token); await client.close(); }
  assert.equal(fs.existsSync(file), false);
  const blocked = await r.call('background_run', { command: 'pgrep -f -l fixture', waitSeconds: 0 });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /macOS/);
  const malformed = await r.call('background_run', { command, typo: true });
  assert.equal(malformed.isError, true);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(r.ledger(), []);
});
