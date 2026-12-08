'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const WorkspaceHooks = require('../src/lib/workspace-hooks');
const AcpWorkspaceHooks = require('../src/lib/runners/acp-kiro-workspace-hooks');
const KiroHookBridge = require('../kit/kiro/KiroHookBridge');
const KiroHookState = require('../kit/kiro/KiroHookState');
const kiroStatePaths = require('../kit/kiro/kiroStatePaths');
const TurnRecord = require('../kit/core/hooks/TurnRecord');
const { shellQuote } = require('./shell-quote');
const kiroFileHook = require('./fixtures/kiro-file-hook.cjs');

const entry = path.resolve(__dirname, '../kit/kiro/hookBridge.js');
const access = { MOUSECREW_CONFIG: 'fixture-config', mousecrew_token: 'fixture-token',
  MOUSECREW_URL: 'fixture-url', PI_MCP_CONFIG_MODE: 'fixture-mode', Mousecrew_Recall_Home: 'fixture-home',
  MOUSECREW_RECALL_RUNTIME: 'fixture-runtime', ELECTRON_RUN_AS_NODE: '1' };
const native = name => ({ hook_event_name: name, session_id: 'session-a', cwd: '/native-cwd',
  tool_name: 'shell', tool_input: { command: 'echo hi', __tool_use_purpose: 'fixture purpose' },
  assistant_response: 'assistant answer', prompt: 'user message', tool_response: { exit_code: 0 } });

async function until(read, label) {
  const deadline = Date.now() + 8000;
  let result;
  do {
    result = read();
    if (result) return result;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`waiting for ${label}`);
}

function fixture(t, events, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiro O'Reilly 工作区-"));
  const script = path.join(root, 'hook.js'), log = path.join(root, 'events.jsonl');
  const probe = path.join(root, 'bridge-env-probe.js'), envLog = path.join(root, 'bridge-env.json');
  // 桥进程这头记真起了哪几份钩子、各从 stdin 收到什么：负载下钩子自己的 node 可能还没跑到写 events 就被掐，只看 events 分不清「起了被掐」和「没起」；
  // 起进程和写 stdin 分开记，「起了、没写就被收掉」也看得见。
  const spawnLog = path.join(root, 'hook-spawns.jsonl');
  fs.writeFileSync(probe, `process.on('exit',()=>require('node:fs').writeFileSync(${JSON.stringify(envLog)},JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(access))}.map(key=>[key,process.env[key]??null])))));
const childProcess = require('node:child_process'), spawn = childProcess.spawn;
let started = 0;
childProcess.spawn = function (file, args, ...rest) {
  const child = spawn.call(this, file, args, ...rest);
  if (!(args || []).some(arg => String(arg).includes('hook.js'))) return child;
  const fs = require('node:fs'), id = ++started;
  fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ started: id }) + '\\n');
  const end = child.stdin.end;
  child.stdin.end = function (data, ...more) {
    fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ delivered: id, file: JSON.parse(data).tool_input?.file_path ?? null }) + '\\n');
    return end.call(this, data, ...more);
  };
  return child;
};`);
  fs.writeFileSync(script, `const fs = require('node:fs');
const event = JSON.parse(fs.readFileSync(0, 'utf8'));
const keys = ${JSON.stringify([...Object.keys(access), 'PATH', 'CLAUDE_PROJECT_DIR', 'ORDINARY'])};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({event, env: Object.fromEntries(keys.map(key => [key, process.env[key] ?? null]))}) + '\\n');
${body}\n`);
  const command = `${shellQuote(process.execPath.replaceAll('\\', '/'))} ${shellQuote(script.replaceAll('\\', '/'))}`;
  const settings = { hooks: Object.fromEntries(events.map(event => [event, [{ matcher: '*', hooks: [
    { type: 'command', command },
  ] }]])) };
  fs.mkdirSync(path.join(root, '.agents'));
  fs.writeFileSync(path.join(root, '.agents', 'hooks.json'), JSON.stringify(settings));
  const owner = new WorkspaceHooks(root, 'window');
  const prepared = owner.prepare();
  assert.equal(prepared.status, 'ready');
  const options = { snapshotPath: prepared.snapshotPath, journalPath: prepared.journalPath,
    stateDir: path.dirname(prepared.snapshotPath), workDir: root, source: 'resume' };
  const paths = kiroStatePaths(options), children = new Set();
  function start(event, env = {}, argument = Buffer.from(JSON.stringify(options)).toString('base64url')) {
    const child = spawn(process.execPath, ['--require', probe, entry, argument], {
      cwd: root, env: { ...process.env, ...access, ORDINARY: 'ordinary-value', ...env }, stdio: 'pipe',
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.stdin.on('error', error => { if (!['EPIPE', 'EOF'].includes(error.code)) throw error; });
    const handle = { child, done: new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    }) };
    children.add(handle);
    void handle.done.finally(() => children.delete(handle));
    child.stdin.end(JSON.stringify(event));
    return handle;
  }
  t.after(async () => {
    for (const handle of children) { handle.child.kill('SIGTERM'); await handle.done; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const rows = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const journal = () => fs.existsSync(prepared.journalPath)
    ? fs.readFileSync(prepared.journalPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const spawns = () => {
    const marks = fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    return marks.filter(mark => 'started' in mark).map(({ started }) => marks.find(mark => mark.delivered === started)?.file ?? null);
  };
  return { root, script, log, owner, prepared, options, paths, settings, rows, journal, spawns, start,
    bridgeEnv: () => JSON.parse(fs.readFileSync(envLog, 'utf8')), run: event => start(event).done };
}

test('取消时刻两平台同读口：新记号命中、旧记号不拦新桥，坏内容明确报错', t => {
  const f = fixture(t, ['PreToolUse'], '');
  const state = new KiroHookState(f.options, f.prepared.assertJournalWritePath);
  fs.writeFileSync(f.paths.cancellation, '200');
  assert.equal(state.cancelledAfter(100), true);
  assert.equal(state.cancelledAfter(200), false);
  assert.equal(state.cancelledAfter(300), false);
  fs.writeFileSync(f.paths.cancellation, '{broken');
  assert.throws(() => state.cancelledAfter(100), /invalid Kiro cancellation time/);
});

test('PreToolUse真桥退2且只给脚本无窗口权限的环境，翻译shell输入但不改桥父环境', async t => {
  const f = fixture(t, ['PreToolUse'], `process.stdout.write(JSON.stringify({ decision: 'block', reason: 'fixture refusal' }));`);
  const result = await f.run(native('preToolUse'));
  assert.equal(result.code, 2); assert.equal(result.stderr, 'fixture refusal'); assert.equal(result.stdout, '');
  const row = f.rows()[0];
  for (const key of Object.keys(access)) assert.equal(row.env[key], null, key);
  assert.ok(row.env.PATH); assert.equal(row.env.CLAUDE_PROJECT_DIR, f.root);
  assert.equal(row.env.ORDINARY, 'ordinary-value');
  assert.deepEqual(f.bridgeEnv(), access);
  assert.equal(row.event.tool_name, 'Bash');
  assert.equal(Object.hasOwn(row.event, 'tool_use_id'), false);
  assert.deepEqual(row.event.tool_input, { command: 'echo hi', description: 'fixture purpose' });
});

test('写替换踩中Edit的new_string门，真桥退2并带钩子中文原话', async t => {
  const f = fixture(t, ['PreToolUse'], `if (event.tool_input.new_string?.includes('禁词')) {
  process.stderr.write('不能写入禁词'); process.exitCode = 2;
}`);
  f.settings.hooks.PreToolUse[0].matcher = 'Edit';
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  const result = await f.run(kiroFileHook('write', { command: 'strReplace', path: 'file', oldStr: 'safe', newStr: '含禁词' }));
  assert.deepEqual(result, { code: 2, signal: null, stdout: '', stderr: '不能写入禁词' });
  assert.equal(f.rows()[0].event.tool_name, 'Edit');
  assert.equal(f.rows()[0].event.tool_input.new_string, '含禁词');
});

test('旧式插入和追加只按new_str过Edit门，整写file_text不盖掉禁词', async t => {
  const f = fixture(t, ['PreToolUse'], `if (event.tool_input.new_string.includes('禁词')) {
  process.stderr.write('插入不能含禁词'); process.exitCode = 2;
}`);
  f.settings.hooks.PreToolUse[0].matcher = 'Edit';
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  for (const command of ['insert', 'append']) {
    const result = await f.run(kiroFileHook('fs_write', { command, path: 'file', new_str: '插入禁词', file_text: 'safe whole' }));
    assert.equal(result.code, 2);
    assert.equal(result.stderr, '插入不能含禁词');
    assert.equal(f.rows().at(-1).event.tool_input.new_string, '插入禁词');
  }
});

test('读两样只第二样踩线，Pre/Post顺序各跑两次，无调用ID，理由去重且只含拦下的话', async t => {
  const f = fixture(t, ['PreToolUse', 'PostToolUse'], `if (event.tool_input.file_path === 'second') {
  process.stderr.write('第二份不能读'); process.exitCode = 2;
}`);
  for (const phase of ['PreToolUse', 'PostToolUse']) f.settings.hooks[phase][0].matcher = 'Read';
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  for (const phase of ['preToolUse', 'postToolUse']) {
    const input = kiroFileHook('read', { operations: [{ mode: 'Line', path: 'first' }, { mode: 'Line', path: 'second' }] }, phase);
    const result = await f.run(input);
    assert.equal(result.code, 2);
    assert.equal(result.stderr, '第二份不能读');
    const events = f.rows().slice(-2).map(row => row.event);
    assert.deepEqual(events.map(event => [event.tool_name, event.tool_input.file_path]), [['Read', 'first'], ['Read', 'second']]);
    assert.ok(events.every(event => !Object.hasOwn(event, 'tool_use_id')));
    if (phase === 'postToolUse') assert.deepEqual(events.map(event => event.tool_response), [input.tool_response, input.tool_response]);
  }
  const duplicate = kiroFileHook('read', { operations: Array(2).fill({ mode: 'Line', path: 'second' }) });
  assert.equal((await f.run(duplicate)).stderr, '第二份不能读');
});

test('第一份坏钩子放行只记账，第二份拦；共同合并口也不把放行诊断混入理由', async t => {
  const f = fixture(t, ['PreToolUse'], `if (event.tool_input.file_path === 'first') process.exitCode = 1;
else { process.stderr.write('只拦第二份'); process.exitCode = 2; }`);
  f.settings.hooks.PreToolUse[0].matcher = 'Read';
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  const input = kiroFileHook('read', { operations: [{ mode: 'Line', path: 'first' }, { mode: 'Line', path: 'second' }] });
  assert.equal((await f.run(input)).stderr, '只拦第二份');
  assert.equal(f.journal().length, 1);
  assert.equal(f.journal()[0].kind, 'failure');
  const bridge = new KiroHookBridge(f.options), run = bridge.host.run.bind(bridge.host);
  t.mock.method(bridge.host, 'run', async (event, options) => {
    const result = await run(event, options);
    return event.tool_input.file_path === 'first' ? { ...result, reason: '钩子坏了：放行诊断' } : result;
  });
  const result = await bridge.handle(input);
  assert.equal(result.code, 2);
  assert.equal(result.stderr, '只拦第二份');
});

test('全放行的多次补话去重，认得读写搜索不记unknown，未知工具仍只记一次', async t => {
  const f = fixture(t, ['PreToolUse'], `process.stdout.write('看到：' + (event.tool_input.file_path ?? event.tool_name));`);
  const unknown = kiroFileHook('mcp_unmeasured', { untouched: true });
  await f.run(unknown); await f.run(unknown);
  const journal = f.journal();
  assert.deepEqual(journal.map(row => [row.kind, row.toolName]), [['unknown_tool', 'mcp_unmeasured']]);
  const input = kiroFileHook('read', { operations: [{ mode: 'Line', path: 'first' },
    { mode: 'Image', image_paths: ['second', 'first'] }, { mode: 'Directory', path: 'dir' }] });
  assert.equal((await f.run(input)).stdout, '看到：first\n看到：second\n看到：read');
  for (const tool of ['glob', 'grep']) await f.run(kiroFileHook(tool, { pattern: 'word' }));
  assert.deepEqual(f.journal(), journal);
});

test('多次读中途取消，丢掉第一份已有的拦截，不跑第三份且不记取消失败', async t => {
  const f = fixture(t, ['SessionStart', 'PreToolUse'], `if (event.hook_event_name === 'SessionStart') process.exit(1);
if (event.tool_input.file_path === 'second') {
  fs.writeFileSync('read-ready', 'ready'); setInterval(() => {}, 1000);
} else { process.stderr.write('第一份已拦'); process.exitCode = 2; }`);
  await f.run(native('agentSpawn'));
  const journal = f.journal();
  assert.equal(journal.length, 1);
  const input = kiroFileHook('read', { operations: ['first', 'second', 'third'].map(path => ({ mode: 'Line', path })) });
  const handle = f.start(input);
  await until(() => fs.existsSync(path.join(f.root, 'read-ready')), 'second read hook ready');
  fs.writeFileSync(f.paths.cancellation, String(Date.now()));
  assert.deepEqual(await handle.done, { code: 0, signal: null, stdout: '', stderr: '' });
  assert.deepEqual(f.rows().slice(1).map(row => row.event.tool_input.file_path), ['first', 'second']);
  assert.deepEqual(f.journal(), journal);
});

test('顺序读共用原单次预算：第一份拦、第二份超时仍在原生等待值前退2，只含第一份理由', async t => {
  const f = fixture(t, ['PreToolUse'], `if (event.tool_input.file_path === 'first') {
  setTimeout(() => { process.stderr.write('第一份不能读'); process.exitCode = 2; }, 5500);
} else setTimeout(() => {}, 12000);`);
  f.settings.hooks.PreToolUse[0].matcher = 'Read';
  f.settings.hooks.PreToolUse[0].hooks[0].timeout = 9;
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  fs.writeFileSync(path.join(f.root, '.agents', 'hooks.json'), JSON.stringify(f.settings));
  const adapter = new AcpWorkspaceHooks({ workDir: f.root, id: 'window' }, null, { onSignal() {} });
  const nativeBudget = adapter.hooks.preToolUse[0].timeout_ms;
  assert.equal(nativeBudget, 14000);
  const started = performance.now();
  const result = await f.run(kiroFileHook('read', { operations: ['first', 'second'].map(path => ({ mode: 'Line', path })) }));
  assert.ok(performance.now() - started < nativeBudget, '必须在给Kiro的原生等待值之前返回，不能丢掉第一份拦截');
  assert.deepEqual(result, { code: 2, signal: null, stdout: '', stderr: '第一份不能读' });
  assert.deepEqual(f.rows().map(row => row.event.tool_input.file_path), ['first', 'second']);
  assert.equal(f.journal().length, 1);
  assert.equal(f.journal()[0].kind, 'failure');
  assert.equal(f.journal()[0].detail, '这次调用的总时限用完');
});

test('批次超时沿坏钩子的onFailure:block拦且记账，外部取消仍由原格证明放行', async t => {
  const f = fixture(t, ['PreToolUse'], `if (event.tool_input.file_path === 'first') setInterval(() => {}, 1000);`);
  Object.assign(f.settings.hooks.PreToolUse[0].hooks[0], { timeout: 0.4, onFailure: 'block' });
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  const result = await f.run(kiroFileHook('read', { operations: ['first', 'second'].map(path => ({ mode: 'Line', path })) }));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /钩子坏了：.*这次调用的总时限用完/);
  const command = f.settings.hooks.PreToolUse[0].hooks[0].command;
  assert.deepEqual(f.journal().map(row => [row.kind, row.command, row.detail]),
    [['failure', command, '这次调用的总时限用完'], ['failure', command, '这次调用的总时限用完']],
    '第一份被批次期限掐掉记一笔，第二份期限已过、不起进程照样记一笔');
  assert.deepEqual(f.spawns(), ['first'], '只起了一份钩子进程、它收到了第一份事件后被批次期限掐掉；第二份期限已过，连进程都不起（起了没收到事件记 null）');
});

test('SessionStart补话带resume，PostToolUse照跑但不吐补话', async t => {
  const f = fixture(t, ['SessionStart', 'PostToolUse'], `process.stdout.write('fixture context');`);
  assert.equal((await f.run(native('agentSpawn'))).stdout, 'fixture context');
  assert.equal(f.rows()[0].event.source, 'resume');
  const post = await f.run(native('postToolUse'));
  assert.equal(post.code, 0); assert.equal(post.stdout, '');
  assert.deepEqual(f.rows()[1].event.tool_response, { exit_code: 0 });
});

test('收尾只续三次，桥的prompt不跑脚本、先删再原样吐补话并清零', async t => {
  const f = fixture(t, ['Stop', 'UserPromptSubmit'], `process.stdout.write(JSON.stringify({ decision: 'block', reason: 'continue once' }));`);
  for (let index = 0; index < 4; index += 1) {
    const result = await f.run(native('stop'));
    assert.equal(result.code, 0);
    assert.equal(result.stdout, index < 3 ? JSON.stringify({ decision: 'block', reason: 'continue once' }) : '');
  }
  assert.deepEqual(f.rows().map(row => row.event.stop_hook_active), [false, true, true, true]);
  assert.ok(f.rows().every(row => row.event.last_assistant_message === 'assistant answer'));
  const limits = f.journal().filter(row => row.kind === 'stop_limit');
  assert.equal(limits.length, 1);
  assert.equal(limits[0].command, f.settings.hooks.Stop[0].hooks[0].command);
  fs.writeFileSync(f.paths.context, 'exact context\n');
  assert.equal((await f.run(native('userPromptSubmit'))).stdout, 'exact context\n');
  assert.equal(fs.existsSync(f.paths.context), false);
  assert.equal(f.rows().length, 4);
  assert.equal((await f.run(native('stop'))).stdout, JSON.stringify({ decision: 'block', reason: 'continue once' }));
  assert.equal(f.rows().at(-1).event.stop_hook_active, false);
  fs.writeFileSync(f.paths.context, '');
  assert.equal((await f.run(native('userPromptSubmit'))).stdout, '');
  assert.equal(fs.existsSync(f.paths.context), false);
});

for (const block of [false, true]) test(`桥补话删除失败不吐，按所选onFailure放拦且原账落一次：${block}`, async t => {
  const f = fixture(t, ['UserPromptSubmit', 'PreToolUse'], `process.stdout.write('known hook context');`);
  assert.equal((await f.run(native('preToolUse'))).stdout, 'known hook context');
  assert.equal(f.rows().length, 1);
  f.settings.hooks.UserPromptSubmit[0].hooks.push({
    ...f.settings.hooks.UserPromptSubmit[0].hooks[0], ...(block && { onFailure: 'block' }),
  });
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  fs.writeFileSync(f.paths.context, 'context must not escape a failed deletion');
  const bridge = new KiroHookBridge(f.options);
  const deletion = t.mock.method(bridge.state, 'deleteContext', () => {
    throw new Error('fixture context deletion denied');
  });
  const reply = await bridge.handle(native('userPromptSubmit'));
  assert.deepEqual(reply, { code: block ? 2 : 0, stdout: '',
    stderr: block ? '钩子坏了：fixture context deletion denied' : '' });
  assert.equal(deletion.mock.callCount(), 1);
  assert.equal(f.rows().length, 1);
  const journal = f.journal();
  assert.equal(journal.length, 1);
  assert.equal(journal[0].kind, 'failure');
  assert.equal(journal[0].event, 'UserPromptSubmit');
  assert.equal(journal[0].detail, 'fixture context deletion denied');
});

test('三种坏快照放行不跑；有正向脚本读回作对照', async t => {
  const f = fixture(t, ['PreToolUse'], `process.stdout.write('known hook ran');`);
  assert.equal((await f.run(native('preToolUse'))).stdout, 'known hook ran');
  assert.equal(f.rows().length, 1);
  const oldFormat = await f.start(native('preToolUse'), {}, JSON.stringify(f.options)).done;
  assert.equal(oldFormat.code, 0); assert.equal(oldFormat.stdout, ''); assert.equal(f.rows().length, 1);
  for (const broken of [null, '{broken', JSON.stringify({ ...f.settings, extra: true })]) {
    if (broken === null) fs.unlinkSync(f.prepared.snapshotPath);
    else fs.writeFileSync(f.prepared.snapshotPath, broken);
    const result = await f.run(native('preToolUse'));
    assert.equal(result.code, 0); assert.equal(result.stdout, ''); assert.equal(f.rows().length, 1);
    f.owner.prepare();
  }
});

for (const block of [false, true]) test(`记账门被换链，主机真抛后按两条中的onFailure判断：${block}`, async t => {
  const f = fixture(t, ['PreToolUse'], `process.exitCode = 1;`);
  f.settings.hooks.PreToolUse[0].hooks.push({ type: 'command', command: f.settings.hooks.PreToolUse[0].hooks[0].command,
    ...(block && { onFailure: 'block' }) });
  fs.writeFileSync(f.prepared.snapshotPath, JSON.stringify(f.settings));
  assert.equal((await f.run(native('preToolUse'))).code, block ? 2 : 0);
  assert.equal(f.journal().length, 2);
  const directory = f.options.stateDir, outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.copyFileSync(f.prepared.snapshotPath, path.join(outside, path.basename(f.prepared.snapshotPath)));
  const before = fs.readdirSync(outside);
  fs.renameSync(directory, `${directory}-old`);
  fs.symlinkSync(outside, directory, 'dir');
  assert.equal((await f.run(native('preToolUse'))).code, block ? 2 : 0);
  assert.deepEqual(fs.readdirSync(outside), before);
});

test('C003计数坏了不装零、写不成不再续，清零失败保留旧数只少续', async t => {
  const f = fixture(t, ['Stop'], `process.stdout.write(JSON.stringify({ decision: 'block', reason: 'stop again' }));`);
  assert.ok((await f.run(native('stop'))).stdout);
  fs.writeFileSync(f.paths.counter, '{broken');
  assert.equal((await f.run(native('stop'))).stdout, '');
  assert.equal(fs.readFileSync(f.paths.counter, 'utf8'), '{broken');
  const bridge = new KiroHookBridge(f.options);
  bridge.state.setCount('session-a', 2);
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.paths.counter) throw Object.assign(new Error('fixture counter write denied'), { code: 'EACCES' });
    return rename(from, to);
  });
  assert.equal((await bridge.handle(native('stop'))).stdout, '');
  assert.equal(bridge.state.stored('session-a').count, 2);
  assert.equal((await bridge.handle(native('userPromptSubmit'))).code, 0);
  assert.equal(bridge.state.stored('session-a').count, 2);
  mocked.mock.restore();
  assert.ok((await bridge.handle(native('stop'))).stdout);
  assert.equal((await bridge.handle(native('stop'))).stdout, '');
  assert.ok(f.journal().some(row => row.kind === 'failure' && row.detail.includes('fixture counter write denied')));
});

test('取消收真孙子且不增记账，已知坏钩子证明同一本账确实会写', async t => {
  const ready = 'grandchild.json';
  const childCode = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`;
  const f = fixture(t, ['SessionStart', 'PreToolUse'], `
if (event.hook_event_name === 'SessionStart') process.exit(1);
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], {stdio:'ignore'});
setInterval(()=>{},1000);`);
  await f.run(native('agentSpawn'));
  assert.equal(f.journal().length, 1);
  const handle = f.start(native('preToolUse'));
  const file = path.join(f.root, ready);
  const pid = await until(() => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).pid; } catch { return null; }
  }, 'grandchild ready');
  if (process.platform === 'win32') fs.writeFileSync(f.paths.cancellation, String(Date.now()));
  else handle.child.kill('SIGTERM');
  const result = await handle.done;
  assert.equal(result.code, 0); assert.equal(result.stdout, '');
  await until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }, 'grandchild gone');
  assert.equal(f.journal().length, 1);
});

const TURN_BODY = `
const seenFile = require('node:path').join(process.env.CLAUDE_PROJECT_DIR, 'seen.jsonl');
if (event.hook_event_name === 'PreToolUse' && String(event.tool_input.command).includes('REFUSE')) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'refused by pre' }));
}
if (event.hook_event_name === 'Stop') {
  const rows = event.transcript_path
    ? fs.readFileSync(event.transcript_path, 'utf8').trim().split('\\n').map(line => JSON.parse(line)) : null;
  fs.appendFileSync(seenFile, JSON.stringify({ path: event.transcript_path ?? null, rows }) + '\\n');
  if (!event.stop_hook_active) process.stdout.write(JSON.stringify({ decision: 'block', reason: 'STOP-REASON keep going' }));
}`;
const kiroNative = (name, fields = {}) => ({ ...native(name), ...fields });
const seen = root => {
  const file = path.join(root, 'seen.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};
const recordRows = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const plain = row => [row.type, row.message.role, Array.isArray(row.message.content)
  ? row.message.content.map(({ id, ...block }) => block) : row.message.content];

test('Kiro 真桥收尾读到这一轮记录：她一句、两次工具（一次被拦）、收尾拦一次再收尾；下一轮从头写、换 uuid', async t => {
  const f = fixture(t, ['UserPromptSubmit', 'PreToolUse', 'Stop'], TURN_BODY);
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  const app = new KiroHookState(f.options, f.prepared.assertJournalWritePath);
  app.endTurn();
  assert.equal((await f.run(kiroNative('userPromptSubmit', { prompt: '她的第一句' }))).code, 0);
  assert.equal((await f.run(kiroNative('preToolUse', { tool_input: { command: 'echo one', __tool_use_purpose: 'first' } }))).code, 0);
  const refused = await f.run(kiroNative('preToolUse', { tool_input: { command: 'REFUSE two' } }));
  assert.deepEqual([refused.code, refused.stderr], [2, 'refused by pre']);
  assert.equal((await f.run(kiroNative('stop', { assistant_response: 'first ending' }))).stdout,
    JSON.stringify({ decision: 'block', reason: 'STOP-REASON keep going' }));
  assert.equal((await f.run(kiroNative('stop', { assistant_response: 'second ending' }))).stdout, '');
  const stops = seen(f.root), pre = f.rows().map(row => row.event).filter(event => event.hook_event_name === 'PreToolUse');
  assert.deepEqual(stops.map(stop => stop.path), [file, file]);
  const rows = stops[1].rows;
  assert.deepEqual(pre.map(event => [event.tool_name, event.tool_input]),
    [['Bash', { command: 'echo one', description: 'first' }], ['Bash', { command: 'REFUSE two' }]]);
  assert.deepEqual(rows.map(plain), [
    ['user', 'user', '她的第一句'],
    ['assistant', 'assistant', [{ type: 'tool_use', name: pre[0].tool_name, input: pre[0].tool_input }]],
    ['assistant', 'assistant', [{ type: 'tool_use', name: pre[1].tool_name, input: pre[1].tool_input }]],
    ['assistant', 'assistant', [{ type: 'text', text: 'first ending' }]],
    ['assistant', 'assistant', [{ type: 'text', text: 'second ending' }]],
  ]);
  assert.deepEqual(stops[0].rows, rows.slice(0, 4));
  assert.ok(rows.slice(1, 3).every(row => !Object.hasOwn(row.message.content[0], 'id')));
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), ['type', 'uuid', 'sessionId', 'timestamp', 'message']);
    assert.equal(row.sessionId, 'session-a');
  }
  assert.equal(new Set(rows.map(row => row.uuid)).size, rows.length);
  assert.ok(!JSON.stringify(rows).includes('STOP-REASON'));
  app.endTurn();
  assert.equal((await f.run(kiroNative('userPromptSubmit', { prompt: '第二句' }))).code, 0);
  const next = recordRows(file);
  assert.deepEqual(next.map(plain), [['user', 'user', '第二句']]);
  assert.notEqual(next[0].uuid, rows[0].uuid);
});

test('Kiro 一次读几份文件：这一轮记录里同一行一份一块 Read，和那几次 PreToolUse 收到的一样，不带调用编号', async t => {
  const f = fixture(t, ['PreToolUse', 'Stop'], TURN_BODY);
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  new KiroHookState(f.options, f.prepared.assertJournalWritePath).endTurn();
  assert.equal((await f.run(kiroNative('userPromptSubmit', { prompt: '读几份' }))).code, 0);
  const read = { ...kiroFileHook('read', { operations: [{ mode: 'Line', path: 'first', start_line: 2 },
    { mode: 'Line', path: 'second' }, { mode: 'Image', image_paths: ['a.png', 'b.png'] }] }), session_id: 'session-a' };
  assert.equal((await f.run(read)).code, 0);
  await f.run(kiroNative('stop', { assistant_response: 'read done' }));
  const pre = f.rows().map(row => row.event).filter(event => event.hook_event_name === 'PreToolUse');
  assert.deepEqual(pre.map(event => [event.tool_name, event.tool_input.file_path]),
    [['Read', 'first'], ['Read', 'second'], ['Read', 'a.png'], ['Read', 'b.png']]);
  const [stop] = seen(f.root);
  assert.equal(stop.path, file);
  assert.deepEqual(stop.rows.map(row => row.type), ['user', 'assistant', 'assistant']);
  assert.deepEqual(stop.rows[1].message.content,
    pre.map(event => ({ type: 'tool_use', name: event.tool_name, input: event.tool_input })));
});

test('Kiro 清单只有收尾钩子时 8 个桥并行记 20KB 的工具调用：只记、放行，读回每行都是整 JSON、条数对', async t => {
  const f = fixture(t, ['Stop'], TURN_BODY);
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  assert.equal((await f.run(kiroNative('userPromptSubmit', { prompt: 'go' }))).code, 0);
  const commands = Array.from({ length: 8 }, (_, index) => `echo ${String(index).repeat(20000)}`);
  const results = await Promise.all(commands.map(command =>
    f.start(kiroNative('preToolUse', { tool_input: { command } })).done));
  for (const result of results) assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', '']);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 9);
  const rows = lines.map(line => JSON.parse(line));
  assert.deepEqual(rows[0].message.content, 'go');
  assert.deepEqual(rows.slice(1).map(row => row.message.content[0].input.command).sort(), [...commands].sort());
  assert.equal(f.rows().length, 0);
});

test('Kiro 清单没有收尾钩子时不建这一轮记录', async t => {
  const f = fixture(t, ['UserPromptSubmit', 'PreToolUse'], '');
  await f.run(kiroNative('userPromptSubmit', { prompt: 'no stop hook' }));
  await f.run(kiroNative('preToolUse'));
  assert.deepEqual(f.rows().map(row => row.event.hook_event_name), ['PreToolUse']);
  assert.equal(fs.existsSync(TurnRecord.beside(f.prepared.snapshotPath)), false);
});

test('Kiro 这一轮记录写不成、收尾前又能写了，收尾也不指向上一轮：计数写不进、旧记录删不掉、两样一起写不成、上一轮没收尾就结束', async t => {
  const f = fixture(t, ['Stop'], TURN_BODY);
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  const bridge = new KiroHookBridge(f.options);
  const app = new KiroHookState(f.options, f.prepared.assertJournalWritePath);
  app.endTurn();
  const prompt = async text => assert.equal((await bridge.handle(kiroNative('userPromptSubmit', { prompt: text }))).code, 0);
  const turn = async (text, beforeStop) => {
    await prompt(text);
    beforeStop?.();
    await bridge.handle(kiroNative('stop', { assistant_response: `${text} done` }));
    app.endTurn();
    return seen(f.root).at(-1);
  };
  const unlink = fs.unlinkSync, rename = fs.renameSync;
  const refuseRecordDelete = () => t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
    if (target === file) throw Object.assign(new Error('fixture record delete denied'), { code: 'EPERM' });
    return unlink(target, ...rest);
  });
  const refuseCounter = () => t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.paths.counter) throw Object.assign(new Error('fixture counter write denied'), { code: 'EACCES' });
    return rename(from, to);
  });
  const restore = mocks => () => { for (const mock of mocks) mock.mock.restore(); };
  const oldPairKept = text => {
    const first = recordRows(file)[0];
    assert.equal(first.message.content, text);
    assert.equal(JSON.parse(fs.readFileSync(f.paths.counter, 'utf8')).turn, first.uuid);
  };
  assert.equal((await turn('第一轮')).path, file);
  let mocks = [refuseCounter()];
  assert.deepEqual(await turn('第二轮', restore(mocks)), { path: null, rows: null });
  assert.equal(recordRows(file)[0].message.content, '第二轮');
  assert.equal((await turn('第三轮')).path, file);
  mocks = [refuseRecordDelete()];
  assert.deepEqual(await turn('第四轮', restore(mocks)), { path: null, rows: null });
  assert.equal((await turn('第五轮')).path, file);
  mocks = [refuseRecordDelete(), refuseCounter()];
  assert.deepEqual(await turn('第六轮', () => { oldPairKept('第五轮'); restore(mocks)(); }), { path: null, rows: null });
  assert.equal((await turn('第七轮')).path, file);
  await prompt('第八轮没收尾');
  app.endTurn();
  mocks = [refuseRecordDelete(), refuseCounter()];
  assert.deepEqual(await turn('第九轮', () => { oldPairKept('第八轮没收尾'); restore(mocks)(); }), { path: null, rows: null });
  const failures = f.journal().filter(row => row.kind === 'failure').map(row => row.detail);
  assert.ok(failures.some(detail => detail.includes('fixture counter write denied')));
  assert.ok(failures.some(detail => detail.includes('fixture record delete denied')));
});
