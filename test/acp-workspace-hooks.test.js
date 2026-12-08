'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const AcpWorkspaceHooks = require('../src/lib/runners/acp-kiro-workspace-hooks');
const { buildShellEnvironment } = require('../src/lib/runners/shell-environments');
const { shellEnvironment } = require('../src/lib/agent-environment');
const { prepareAgent } = require('../src/lib/runners/acp-kiro-agent');
const { normalizeAgent, validateAgents } = require('../src/config');
const { fakeProcess } = require('./fixtures/runtime-contract-harness');
const { shellQuote } = require('./shell-quote');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');
const { normalCommandTimeoutMs } = require('./windows-fake-command');

const access = { MOUSECREW_CONFIG: 'fixture-config', mousecrew_token: 'fixture-token', MOUSECREW_URL: 'fixture-url',
  PI_MCP_CONFIG_MODE: 'fixture-mode', Mousecrew_Recall_Home: 'fixture-recall', ELECTRON_RUN_AS_NODE: '1' };

async function until(read, label, ms = 5000) {
  const deadline = Date.now() + ms;
  do {
    const result = read();
    if (result) return result;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`waiting for ${label}`);
}

function fixture(t, events = ['UserPromptSubmit'], timeouts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp hooks O'Reilly 中文-"));
  const script = path.join(root, 'hook.js'), log = path.join(root, 'input.jsonl'), ready = path.join(root, 'grandchild.json');
  const child = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`;
  fs.writeFileSync(script, `const fs=require('node:fs');const event=JSON.parse(fs.readFileSync(0,'utf8'));
const keys=${JSON.stringify([...Object.keys(access), 'PATH', 'CLAUDE_PROJECT_DIR', 'ORDINARY'])};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({at:Date.now(),event,env:Object.fromEntries(keys.map(key=>[key,process.env[key]??null]))})+'\\n');
if(event.prompt==='wait'){require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore'});setInterval(()=>{},1000);}
else if(event.prompt==='block') process.stdout.write(JSON.stringify({decision:'block',reason:'fixture blocked'}));
else if(event.prompt==='context') process.stdout.write('fixture context');
`);
  const settings = { hooks: Object.fromEntries(events.map(event => [event, [{ matcher: '*', hooks:
    (timeouts[event] || [undefined]).map(timeout => ({ type: 'command',
      command: `${shellQuote(process.execPath.replaceAll('\\', '/'))} ${shellQuote(script.replaceAll('\\', '/'))}`,  ...(timeout !== undefined && { timeout }) })),
  }]])) };
  fs.mkdirSync(path.join(root, '.agents'));
  fs.writeFileSync(path.join(root, '.agents', 'hooks.json'), JSON.stringify(settings));
  const workspace = { id: 'workspace', displayName: 'fixture workspace', workDir: root,
    env: { ORDINARY: 'ordinary-value' } };
  const agent = { id: 'window', runner: 'acp', transport: 'local', workspace: workspace.id,
    acp: { provider: 'kiro', env: { ...access, ...acpHomeEnv(root) } } };
  assert.deepEqual(validateAgents([agent], [workspace]).errors, []);
  const cfg = normalizeAgent(agent, [workspace]);
  assert.deepEqual(cfg.env, workspace.env);
  assert.deepEqual(cfg.acp.env, { ...access, ...acpHomeEnv(root) });
  const signals = [], sent = [], pending = [];
  const hooks = new AcpWorkspaceHooks(cfg, 'session-a', { onSignal: (_proc, signal) => signals.push(signal) });
  const proc = fakeProcess();
  hooks.attach(proc);
  const write = (text, target = proc) => {
    const accepted = hooks.write(target, { text, sessionId: 'session-a',
      sendPrompt: () => sent.push(text) });
    if (accepted) pending.push(hooks.hookRun.promise);
    return accepted;
  };
  t.after(async () => {
    hooks.stop();
    await Promise.all(pending);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const rows = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const pid = () => { try { return JSON.parse(fs.readFileSync(ready, 'utf8')).pid; } catch { return null; } };
  return { root, cfg, hooks, proc, signals, sent, write, rows, pid };
}

test('C002同一环境函数供!调用，保留普通环境而去五类权限名', t => {
  const f = fixture(t);
  const expected = buildShellEnvironment(f.cfg);
  assert.deepEqual(shellEnvironment.call({ cfg: f.cfg }), expected);
  for (const key of Object.keys(access).filter(key => key !== 'ELECTRON_RUN_AS_NODE')) assert.equal(expected[key], undefined, key);
  assert.equal(expected.ORDINARY, 'ordinary-value'); assert.ok(expected.PATH);
});

test('只挂实际时机；Stop额外挂prompt清零；prepareAgent没有hooks不加键且租约不误删新文件', t => {
  const f = fixture(t, ['SessionStart', 'PreToolUse', 'Stop']);
  assert.deepEqual(Object.keys(f.hooks.hooks).sort(), ['agentSpawn', 'preToolUse', 'stop', 'userPromptSubmit']);
  assert.equal(f.hooks.hooks.preToolUse[0].matcher, '*');
  assert.deepEqual(f.hooks.flows, []);
  for (const name of ['agentSpawn', 'preToolUse', 'stop']) assert.equal(f.hooks.hooks[name][0].timeout_ms, 605000);
  assert.equal(f.hooks.hooks.userPromptSubmit[0].timeout_ms, 5000);
  const first = prepareAgent(f.cfg, undefined, []);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(first.file, 'utf8')), 'hooks'), false);
  const next = prepareAgent(f.cfg, f.hooks.hooks, []);
  first.cleanup();
  assert.equal(fs.existsSync(next.file), true);
  const agent = JSON.parse(fs.readFileSync(next.file, 'utf8'));
  if (f.hooks.hooks) assert.deepEqual(agent.hooks, f.hooks.hooks);
  if (process.platform !== 'win32') assert.equal(fs.statSync(next.file).mode & 0o777, 0o600);
  next.cleanup();
});

test('原生预算从各时机并行最长实际限时加五秒，并向上取整后写入agent配置', t => {
  const names = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];
  const f = fixture(t, names, { SessionStart: [0.1, 0.4], UserPromptSubmit: [0.7],
    PreToolUse: [0.5, 1.0005], PostToolUse: [0.8], Stop: [0.3, 0.9] });
  const lease = prepareAgent(f.cfg, f.hooks.hooks, []);
  try {
    const hooks = JSON.parse(fs.readFileSync(lease.file, 'utf8')).hooks;
    const budgets = Object.fromEntries(Object.entries(hooks).map(([name, entries]) => [name, entries[0].timeout_ms]));
    assert.deepEqual(budgets, { agentSpawn: 5400, preToolUse: 6001, postToolUse: 5800, stop: 5900, userPromptSubmit: 5700 });
  } finally { lease.cleanup(); }
});

test('有收尾就挂preToolUse，每个原生条目的max_output_size按代跑的Hook数留足、不低于Kiro默认', t => {
  const perHook = 10000 * 6 + 64;
  const stopOnly = fixture(t, ['Stop']).hooks.hooks;
  assert.deepEqual(Object.keys(stopOnly).sort(), ['preToolUse', 'stop', 'userPromptSubmit']);
  assert.equal(stopOnly.preToolUse[0].matcher, '*');
  assert.deepEqual(Object.fromEntries(Object.entries(stopOnly).map(([name, entries]) => [name, entries[0].max_output_size])),
    { preToolUse: 10240, stop: perHook, userPromptSubmit: 10240 });
  const starts = fixture(t, ['SessionStart', 'PostToolUse'], { SessionStart: [1, 2, 3] }).hooks.hooks;
  assert.deepEqual(Object.keys(starts).sort(), ['agentSpawn', 'postToolUse']);
  assert.equal(starts.agentSpawn[0].max_output_size, 3 * perHook);
  assert.equal(starts.postToolUse[0].max_output_size, perHook);
});

test('timeout 1e308写入Kiro配置仍是有限整数，不序列化成null', t => {
  const f = fixture(t, ['PreToolUse'], { PreToolUse: [1e308] });
  const lease = prepareAgent(f.cfg, f.hooks.hooks, []);
  try {
    const budget = JSON.parse(fs.readFileSync(lease.file, 'utf8')).hooks.preToolUse[0].timeout_ms;
    assert.equal(Number.isSafeInteger(budget), true, '原生timeout_ms必须是有限整数，不能是null');
    assert.equal(budget, 2147488647);
  } finally { lease.cleanup(); }
});

test('后台拦下5秒内自收且不调用发送；下一条先写空补话', async t => {
  const f = fixture(t);
  assert.equal(f.write('context'), true);
  await until(() => f.sent.length === 1, 'context allowed');
  assert.equal(fs.readFileSync(f.hooks.paths.context, 'utf8'), 'fixture context');
  const row = f.rows()[0];
  for (const key of Object.keys(access)) assert.equal(row.env[key], null, key);
  assert.ok(row.env.PATH); assert.equal(row.env.CLAUDE_PROJECT_DIR, f.root); assert.equal(row.env.ORDINARY, 'ordinary-value');
  f.write('block');
  const failure = await until(() => f.signals.find(signal => signal.type === 'failure'), 'own failure before five seconds');
  assert.equal(failure.message, '工作区 Hook 拦下了这条消息：fixture blocked');
  assert.deepEqual(f.sent, ['context']);
  f.write('empty');
  await until(() => f.sent.length === 2, 'empty context allowed');
  assert.equal(fs.existsSync(f.hooks.paths.context), true);
  assert.equal(fs.readFileSync(f.hooks.paths.context, 'utf8'), '');
  assert.equal(f.rows().at(-1).event.prompt, 'empty');
});

test('后台abort先停真孙子再done，旧脚本回来不写不发，下一条照常', async t => {
  const f = fixture(t);
  f.write('wait');
  const pid = await until(f.pid, 'grandchild ready');
  assert.equal(f.hooks.abort(f.proc), true);
  await until(() => f.signals.some(signal => signal.type === 'done'), 'abort done', normalCommandTimeoutMs(5000));
  await until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }, 'grandchild gone', normalCommandTimeoutMs(5000));
  assert.deepEqual(f.sent, []);
  assert.equal(fs.existsSync(f.hooks.paths.context), false);
  const marker = Number(fs.readFileSync(f.hooks.paths.cancellation, 'utf8'));
  assert.ok(Number.isSafeInteger(marker) && marker >= f.rows()[0].at);
  f.write('next');
  await until(() => f.sent.length === 1, 'next prompt');
  assert.deepEqual(f.sent, ['next']);
});

test('后台发起即挂proc.exit：退出收孙子不信号，不把旧句送给下个进程', async t => {
  const f = fixture(t);
  f.write('wait');
  const pid = await until(f.pid, 'grandchild ready');
  f.proc.emit('exit', 1);
  await until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }, 'exit grandchild gone', normalCommandTimeoutMs(5000));
  assert.deepEqual(f.sent, []); assert.deepEqual(f.signals, []);
  const marker = Number(fs.readFileSync(f.hooks.paths.cancellation, 'utf8'));
  assert.ok(Number.isSafeInteger(marker) && marker >= f.rows()[0].at);
  const next = fakeProcess();
  f.hooks.attach(next);
  f.write('next', next);
  await until(() => f.sent.length === 1, 'new process prompt');
  assert.deepEqual(f.sent, ['next']);
});

test('有收尾钩子时起窗口就换 Kiro 轮次标记、每轮结束再换；换不成照「钩子坏了」报；没有收尾钩子不写', t => {
  const f = fixture(t, ['Stop']);
  const epoch = hooks => fs.readFileSync(hooks.paths.epoch, 'utf8');
  const first = epoch(f.hooks);
  assert.match(first, /^[0-9a-f-]{36}$/);
  f.hooks.turnEnded(f.proc);
  const second = epoch(f.hooks);
  assert.notEqual(second, first);
  const rename = fs.renameSync;
  const refused = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.kiro-epoch')) throw Object.assign(new Error('fixture epoch write denied'), { code: 'EACCES' });
    return rename(from, to);
  });
  f.hooks.turnEnded(f.proc);
  assert.equal(epoch(f.hooks), second);
  assert.deepEqual(f.signals.filter(signal => signal.kind === 'error').map(signal => signal.text),
    ['钩子坏了：fixture epoch write denied']);
  const launch = fixture(t, ['Stop']);
  assert.equal(fs.existsSync(launch.hooks.paths.epoch), false);
  assert.deepEqual(launch.hooks.flows.map(flow => flow.text), ['钩子坏了：fixture epoch write denied']);
  refused.mock.restore();
  const none = fixture(t, ['UserPromptSubmit']);
  none.hooks.turnEnded(none.proc);
  assert.equal(fs.existsSync(none.hooks.paths.epoch), false);
});
