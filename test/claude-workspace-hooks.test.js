'use strict';

// 事件骨架照真 Claude 2.1.322 的输出剥，值换成这里的。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeRunner = require('../src/lib/runners/claude');

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ws-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const cfg = {
    id: 'test-claude', runner: 'claude', contextLimit: 200_000, compactKind: 'work',
    workDir, claudeHome: path.join(root, 'missing-claude-home'),
    localMcp: false, kimiCu: false, ...overrides,
  };
  return { root, workDir, cfg };
}

function writeManifest(workDir, hooks) {
  fs.mkdirSync(path.join(workDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.agents', 'hooks.json'), JSON.stringify({ hooks }));
}

function settingsOf(args) {
  return JSON.parse(args[args.indexOf('--settings') + 1]);
}

function journalRows(workDir, id = 'test-claude') {
  const file = path.join(workDir, '.mousecrew', 'hooks', `${id}.log.jsonl`);
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function waitFor(read, label) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`);
}

const WS_PRE = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo  ws-pre --flag "$VAR"  >>/tmp/ws; exit 1' }] };
const WS_POST = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ws-post' }] };
const WS_STOP = { matcher: '', hooks: [{ type: 'command', command: 'echo ws-stop' }] };
const WS_SESSION = { matcher: '', hooks: [{ type: 'command', command: 'echo ws-session' }] };

function manifestHooks() {
  return {
    PreToolUse: [WS_PRE],
    PostToolUse: [WS_POST],
    Stop: [WS_STOP],
    SessionStart: [WS_SESSION],
    UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'echo ws-ups' }] }],
  };
}

function hookStarted(hookId, hookName, hookEvent, sessionId = 'ws-test-session') {
  return { type: 'system', subtype: 'hook_started', hook_id: hookId, hook_name: hookName, hook_event: hookEvent,
    uuid: `uuid-started-${hookId}`, session_id: sessionId };
}

function hookResponse(hookId, hookName, hookEvent, values) {
  return { type: 'system', subtype: 'hook_response', hook_id: hookId, hook_name: hookName, hook_event: hookEvent,
    output: '', stdout: '', stderr: '', exit_code: 0, outcome: 'success',
    uuid: `uuid-response-${hookId}`, session_id: 'ws-test-session', ...values };
}

function fakeProcess() {
  const handlers = {};
  return {
    stdin: { writable: true, write() {} },
    on(name, fn) { handlers[name] = fn; },
    handlers,
  };
}

function flowTexts(signals) {
  return signals.filter(signal => signal.type === 'flow').map(signal => signal.text);
}

test('ready 时清单条目逐字节追加在 App 条目之后，带 --include-hook-events，快照起完就删', t => {
  const tmp = fixture(t);
  const idFile = path.join(tmp.workDir, 'id.md');
  fs.writeFileSync(idFile, 'x');
  const { workDir, cfg } = { workDir: tmp.workDir, cfg: { ...tmp.cfg, wakeItems: [{ name: 'identity', mode: 'file', path: idFile, maxBytes: 100 }] } };
  writeManifest(workDir, manifestHooks());
  const args = new ClaudeRunner(cfg).buildSpawnArgs(null).args;
  const settings = settingsOf(args);
  for (const [event, entries] of Object.entries(manifestHooks())) {
    assert.deepEqual(settings.hooks[event].slice(-entries.length), entries, `${event} 尾部和清单逐字节一样`);
  }
  assert.equal(settings.hooks.SessionStart.length, 2, 'App 唤醒条目在前、清单条目在后');
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /wakeItem\.js/);
  assert.deepEqual(settings.hooks.SessionStart[1], WS_SESSION);
  assert.equal(settings.hooks.PostToolUse.length, 2);
  assert.match(settings.hooks.PostToolUse[0].hooks[0].command, /washReminder\.js/);
  assert.deepEqual(settings.hooks.PostToolUse[1], WS_POST);
  assert.equal(args.includes('--include-hook-events'), true);
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'hooks', 'test-claude.json')), false, '快照只给 HookHost 读那一次');
});

test('五个时机以外的、type 不是 command 的也原样交', t => {
  const { workDir, cfg } = fixture(t);
  const unusual = { matcher: 'Bash', hooks: [{ type: 'prompt', prompt: 'look twice' }] };
  writeManifest(workDir, { Notification: [{ matcher: '', hooks: [{ type: 'command', command: 'echo other-event' }] }], PreToolUse: [unusual] });
  const settings = settingsOf(new ClaudeRunner(cfg).buildSpawnArgs(null).args);
  assert.deepEqual(settings.hooks.Notification, [{ matcher: '', hooks: [{ type: 'command', command: 'echo other-event' }] }]);
  assert.deepEqual(settings.hooks.PreToolUse.slice(-1), [unusual]);
});

test('missing 时整份命令行逐字不变、不落文件、不说话', t => {
  const { workDir, cfg } = fixture(t);
  const runner = new ClaudeRunner(cfg);
  const built = runner.buildSpawnArgs('session-a');
  fs.mkdirSync(path.join(workDir, '.agents'), { recursive: true });
  const control = new ClaudeRunner({ ...cfg, workDir: path.dirname(workDir) }).buildSpawnArgs('session-a');
  assert.equal(built.args.includes('--include-hook-events'), false);
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'hooks')), false, '不落快照也不建 hooks 目录');
  const signals = runner.translate({ type: 'system', subtype: 'init', session_id: 's' });
  assert.equal(flowTexts(signals).filter(text => text.includes('Hook')).length, 0);
  assert.equal(control.args.includes('--include-hook-events'), false);
});

test('invalid 和超长：不挂、不加开关、照常起、各只说一次', t => {
  const { workDir, cfg } = fixture(t);
  fs.mkdirSync(path.join(workDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.agents', 'hooks.json'), '{bad json');
  const broken = new ClaudeRunner(cfg);
  const brokenArgs = broken.buildSpawnArgs(null).args;
  assert.equal(brokenArgs.includes('--include-hook-events'), false);
  assert.equal(settingsOf(brokenArgs).hooks?.PreToolUse, undefined);
  let signals = broken.translate({ type: 'system', subtype: 'init', session_id: 's1' });
  const invalid = flowTexts(signals).filter(text => text.startsWith('工作区 Hook 清单读不了：'));
  assert.equal(invalid.length, 1);
  assert.match(invalid[0], /这扇窗口没挂工作区的 Hook，改好以后下次起窗口生效$/);
  signals = broken.translate({ type: 'system', subtype: 'status', status: 'other' });
  assert.equal(flowTexts(signals).filter(text => text.includes('Hook')).length, 0, '同一种只说一次');

  const longCommand = `echo ${'x'.repeat(12000)}`;
  writeManifest(workDir, { Stop: [{ matcher: '', hooks: [{ type: 'command', command: longCommand }] }] });
  const big = new ClaudeRunner(cfg);
  const bigArgs = big.buildSpawnArgs(null).args;
  assert.equal(bigArgs.includes('--include-hook-events'), false);
  assert.equal(settingsOf(bigArgs).hooks?.Stop, undefined);
  const text = flowTexts(big.translate({ type: 'system', subtype: 'init', session_id: 's2' }))
    .find(row => row.startsWith('工作区 Hook 清单太长（'));
  assert.match(text, /字，上限 12000），这扇窗口没挂工作区的 Hook$/);
  const counted = Number(/清单太长（(\d+) 字/.exec(text)[1]);
  assert.equal(counted, JSON.stringify({ Stop: [{ matcher: '', hooks: [{ type: 'command', command: longCommand }] }] }).length);
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'hooks', 'test-claude.json')), false, '拒挂不留快照');
});

test('四个以外的时机照今天画：Setup 成功也是两行', t => {
  const { cfg } = fixture(t);
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  const rows = drain(runner, [
    hookStarted('setup-1', 'Setup:init', 'Setup'),
    hookResponse('setup-1', 'Setup:init', 'Setup', { exit_code: 0, outcome: 'success' }),
  ]).filter(signal => signal.type === 'flow' && signal.kind === 'raw');
  assert.equal(rows.length, 2, 'started 和 response 各一行灰行，和没这张单时一样');
});

test('前一次记账迟拒，换过进程不再冒提示', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ws-hooks-late-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  writeManifest(workDir, manifestHooks());
  const cfg = {
    id: 'test-claude', runner: 'claude', contextLimit: 200_000, compactKind: 'work',
    workDir, claudeHome: path.join(root, 'missing-claude-home'), localMcp: false, kimiCu: false,
  };
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  const journal = path.join(workDir, '.mousecrew', 'hooks');
  fs.rmSync(journal, { recursive: true, force: true });
  fs.writeFileSync(journal, 'a file blocks the journal directory');
  for (const event of [
    hookStarted('late-1', 'PreToolUse:Bash', 'PreToolUse'),
    hookResponse('late-1', 'PreToolUse:Bash', 'PreToolUse', { exit_code: 1, outcome: 'error', stderr: 'pre-fail\n' }),
  ]) runner.translate(event);
  assert.equal(fs.existsSync(path.join(workDir, '.agents', 'hooks.json')), true);
  fs.rmSync(path.join(workDir, '.agents'), { recursive: true, force: true });
  runner.buildSpawnArgs(null);
  await new Promise(resolve => setTimeout(resolve, 300));
  const signals = runner.translate({ type: 'system', subtype: 'status', status: 'x' });
  assert.equal(flowTexts(signals).filter(text => text.startsWith('工作区 Hook 坏了记不了账：')).length, 0,
    '迟到的拒绝归在记账的那次起进程上，换过进程不说');
});

test('旧进程的迟拒起过新进程才到，顶不掉新进程这次的记账提示', async t => {
  const { workDir, cfg } = fixture(t);
  writeManifest(workDir, manifestHooks());
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  const oldSession = runner.workspaceSession;
  runner.buildSpawnArgs(null);
  assert.notEqual(runner.workspaceSession, oldSession, '两次起进程各有各的记账格');
  runner._workspaceNotice('journal', '工作区 Hook 坏了记不了账：旧进程这笔', oldSession);
  runner._workspaceNotice('journal', '工作区 Hook 坏了记不了账：新进程这笔');
  const signals = runner.translate({ type: 'system', subtype: 'status', status: 'x' });
  const complained = flowTexts(signals).filter(text => text.startsWith('工作区 Hook 坏了记不了账：'));
  assert.deepEqual(complained, ['工作区 Hook 坏了记不了账：新进程这笔'], '只有本次起进程那一句，旧拒丢弃不占键');
});

test('同一次起进程里同种类只说一次：显示以后再失败不再出提示、灰行照画，不同种类各占一行', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ws-hooks-once-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  writeManifest(workDir, manifestHooks());
  const cfg = {
    id: 'test-claude', runner: 'claude', contextLimit: 200_000, compactKind: 'work',
    workDir, claudeHome: path.join(root, 'missing-claude-home'), localMcp: false, kimiCu: false,
  };
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  const journal = path.join(workDir, '.mousecrew', 'hooks');
  fs.rmSync(journal, { recursive: true, force: true });
  fs.writeFileSync(journal, 'a file blocks the journal directory');
  const fail = (id) => [
    hookStarted(id, 'PreToolUse:Bash', 'PreToolUse'),
    hookResponse(id, 'PreToolUse:Bash', 'PreToolUse', { exit_code: 1, outcome: 'error', stderr: `${id}-fail\n` }),
  ];
  for (const event of fail('once-1')) runner.translate(event);
  await new Promise(resolve => setTimeout(resolve, 300));
  const first = flowTexts(runner.translate({ type: 'system', subtype: 'status', status: 'x' }))
    .filter(text => text.startsWith('工作区 Hook 坏了记不了账：'));
  assert.equal(first.length, 1, '第一次记账失败显示一条');
  for (const event of fail('once-2')) runner.translate(event);
  await new Promise(resolve => setTimeout(resolve, 300));
  const second = runner.translate({ type: 'system', subtype: 'status', status: 'y' });
  assert.equal(flowTexts(second).filter(text => text.startsWith('工作区 Hook 坏了记不了账：')).length, 0,
    '同一进程同种类再失败不再出提示');
  const again = flowTexts(runner.translate({ type: 'system', subtype: 'status', status: 'z' }))
    .filter(text => text.startsWith('工作区 Hook 坏了记不了账：'));
  assert.equal(again.length, 0, '显示过的提示不重复画');
});

test('同一次起进程不同种类各占一行，编号不重复、后来的不顶掉前一行', async t => {
  const { workDir, cfg } = fixture(t);
  writeManifest(workDir, manifestHooks());
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  runner._workspaceNotice('host', '工作区 Hook 坏了记不了账：host 这句');
  const first = runner.translate({ type: 'system', subtype: 'status', status: 'x' });
  runner._workspaceNotice('journal', '工作区 Hook 坏了记不了账：journal 这句');
  const second = runner.translate({ type: 'system', subtype: 'status', status: 'y' });
  const rows = [...first, ...second].filter(signal => signal.type === 'flow' && signal.kind === 'process');
  assert.equal(rows.length, 2, '两种各一行');
  assert.notEqual(rows[0].id, rows[1].id, '编号不重复');
  assert.deepEqual(rows.map(row => row.text), ['工作区 Hook 坏了记不了账：host 这句', '工作区 Hook 坏了记不了账：journal 这句']);
  assert.equal(rows[0].text.includes('journal'), false, '后来的不顶掉前一行');
});

test('命令里多空格、引号、$变量逐字节保留', t => {
  const { workDir, cfg } = fixture(t);
  const exact = `bash -c 'echo  spaced   "quoted" $HOME $X && printf %s end'`;
  writeManifest(workDir, { PreToolUse: [{ matcher: 'Bash|Edit', hooks: [{ type: 'command', command: exact, timeout: 7 }] }] });
  const settings = settingsOf(new ClaudeRunner(cfg).buildSpawnArgs(null).args);
  const entry = settings.hooks.PreToolUse.at(-1);
  assert.equal(entry.hooks[0].command, exact);
  assert.equal(entry.hooks[0].timeout, 7);
  assert.equal(entry.matcher, 'Bash|Edit');
});

function startedRunner(t, overrides = {}) {
  const { workDir, cfg } = fixture(t, overrides);
  writeManifest(workDir, manifestHooks());
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  return { runner, workDir };
}

function drain(runner, events) {
  return events.map(event => runner.translate(event)).flat();
}

test('退 0、JSON 拦、退 2：不画不记', async t => {
  const { runner, workDir } = startedRunner(t);
  for (const [serial, [exitCode, outcome, stdout, stderr]] of [
    [0, 'success', 'plain ok\n', ''],
    [0, 'success', '{"decision":"block","reason":"json-block-reason"}\n', ''],
    [2, 'error', '', 'deliberate-block\n'],
  ].entries()) {
    const id = `pre-${serial}-${exitCode}-${outcome}`;
    const signals = drain(runner, [
      hookStarted(id, 'PreToolUse:Bash', 'PreToolUse'),
      hookResponse(id, 'PreToolUse:Bash', 'PreToolUse', { exit_code: exitCode, outcome, stdout, stderr, output: stdout || stderr }),
    ]);
    assert.deepEqual(signals.filter(signal => signal.type === 'flow'), [], `${outcome}/${exitCode} 不画`);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(journalRows(workDir), []);
});

test('退 1、退 0 JSON 坏、超时的 cancelled：各画一行灰行、记一笔', async t => {
  const { runner, workDir } = startedRunner(t);
  const cases = [
    ['pre-exit1', 'PreToolUse:Bash', 'PreToolUse', { exit_code: 1, outcome: 'error', stderr: 'pre-fail\n', output: 'pre-fail\n' }],
    ['post-badjson', 'PostToolUse:Bash', 'PostToolUse', { exit_code: 0, outcome: 'error', stdout: '{bad}\n', output: '{bad}\n', stderr: 'Hook output looks like a JSON object but is not valid JSON' }],
    ['stop-timeout', 'Stop', 'Stop', { exit_code: 1, outcome: 'cancelled', stderr: '' }],
  ];
  let drawn = 0;
  for (const [id, name, event, values] of cases) {
    const signals = drain(runner, [hookStarted(id, name, event), hookResponse(id, name, event, values)]);
    const raws = signals.filter(signal => signal.type === 'flow' && signal.kind === 'raw');
    assert.equal(raws.length, 1, `${name} 画一行灰行`);
    drawn += raws.length;
  }
  assert.equal(drawn, 3);
  const rows = await waitFor(() => journalRows(workDir).length >= 3 && journalRows(workDir),
    () => `three journal rows; have ${JSON.stringify(journalRows(workDir))}`);
  assert.deepEqual(rows.map(row => [row.event, row.command, row.kind]), [
    ['PreToolUse', 'PreToolUse:Bash', 'failure'],
    ['PostToolUse', 'PostToolUse:Bash', 'failure'],
    ['Stop', 'Stop', 'failure'],
  ]);
  assert.match(rows[0].detail, /^Claude 没说是哪一条：error，退 1：pre-fail/);
  assert.match(rows[2].detail, /^Claude 没说是哪一条：cancelled，退 1：/);
});

test('先按停止再来的 cancelled：不画不记', async t => {
  const { runner, workDir } = startedRunner(t);
  runner.abort(fakeProcess());
  const signals = drain(runner, [
    hookStarted('aborted-pre', 'PreToolUse:Bash', 'PreToolUse'),
    hookResponse('aborted-pre', 'PreToolUse:Bash', 'PreToolUse', { exit_code: 1, outcome: 'cancelled' }),
  ]);
  assert.deepEqual(signals.filter(signal => signal.type === 'flow'), []);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(journalRows(workDir), []);
});

test('清单里对不上的工具名只画不记；表外的 outcome 画灰行不记', async t => {
  const { runner, workDir } = startedRunner(t);
  const signals = drain(runner, [
    hookStarted('unknown-tool', 'PreToolUse:Write', 'PreToolUse'),
    hookResponse('unknown-tool', 'PreToolUse:Write', 'PreToolUse', { exit_code: 1, outcome: 'error', stderr: 'write-fail\n' }),
  ]);
  assert.equal(signals.filter(signal => signal.type === 'flow' && signal.kind === 'raw').length, 1);
  const odd = drain(runner, [
    hookStarted('odd-outcome', 'PreToolUse:Bash', 'PreToolUse'),
    hookResponse('odd-outcome', 'PreToolUse:Bash', 'PreToolUse', { exit_code: 0, outcome: 'non_blocking_error', stderr: 'odd\n' }),
  ]);
  assert.equal(odd.filter(signal => signal.type === 'flow' && signal.kind === 'raw').length, 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(journalRows(workDir), []);
});

test('SessionStart 照今天画；坏了照记', async t => {
  const { runner, workDir } = startedRunner(t);
  const signals = drain(runner, [
    hookStarted('ss-one', 'SessionStart:startup', 'SessionStart'),
    hookResponse('ss-one', 'SessionStart:startup', 'SessionStart', { exit_code: 1, outcome: 'error', stderr: 'ss-fail\n', output: 'ss-fail\n' }),
  ]);
  const raws = signals.filter(signal => signal.type === 'flow' && signal.kind === 'raw');
  assert.equal(raws.length, 2, 'started 和 response 都照灰行画');
  const rows = await waitFor(() => journalRows(workDir).length && journalRows(workDir), 'SessionStart failure row');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'SessionStart');
  assert.equal(rows[0].command, 'SessionStart:startup');
});

test('App 唤醒钩子的事件照今天，不进记账', async t => {
  const { runner, workDir } = startedRunner(t);
  const own = hookResponse('own-wake', 'SessionStart:startup', 'SessionStart', {
    exit_code: 1, outcome: 'error', stderr: 'x __MOUSECREW_CLAUDE_WAKE_HOOK_V1__\n',
  });
  drain(runner, [own]);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(journalRows(workDir), []);
});

test('外来的 hook_progress 不画', t => {
  const { runner } = startedRunner(t);
  const progress = { type: 'system', subtype: 'hook_progress', hook_id: 'p1', hook_name: 'PreToolUse:Bash',
    hook_event: 'PreToolUse', output: 'half', uuid: 'u-progress', session_id: 'ws-test-session' };
  const signals = runner.translate(progress);
  assert.deepEqual(signals.filter(signal => signal.type === 'flow' && signal.kind === 'raw'), []);
});

test('带配对的 progress 和 response：started 只在 SessionStart 画', async t => {
  const { runner, workDir } = startedRunner(t);
  drain(runner, [hookStarted('pp1', 'PreToolUse:Bash', 'PreToolUse')]);
  const progress = { type: 'system', subtype: 'hook_progress', hook_id: 'pp1', hook_name: 'PreToolUse:Bash',
    hook_event: 'PreToolUse', output: 'half', uuid: 'u-progress-pp1', session_id: 'ws-test-session' };
  assert.deepEqual(runner.translate(progress).filter(signal => signal.type === 'flow' && signal.kind === 'raw'), [], 'progress 和它的 started 都不画');
  drain(runner, [hookStarted('pp2', 'PreToolUse:Bash', 'PreToolUse')]);
  const broken = runner.translate(hookResponse('pp2', 'PreToolUse:Bash', 'PreToolUse',
    { exit_code: 1, outcome: 'error', stderr: 'pre-pair-fail\n' }));
  assert.equal(broken.filter(signal => signal.type === 'flow' && signal.kind === 'raw').length, 1, '坏的 response 只画它自己这一行');
  drain(runner, [hookStarted('pp3', 'SessionStart:startup', 'SessionStart')]);
  const sessionRows = runner.translate(hookResponse('pp3', 'SessionStart:startup', 'SessionStart',
    { exit_code: 0, outcome: 'success' })).filter(signal => signal.type === 'flow' && signal.kind === 'raw');
  assert.equal(sessionRows.length, 2, 'SessionStart 照今天画两行');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(journalRows(workDir).length, 1, '只有坏的那一笔');
  assert.equal(journalRows(workDir)[0].event, 'PreToolUse');
});

test('记账被拒只说一次、translate 不抛、没有未处理的 rejection', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ws-hooks-journal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  writeManifest(workDir, manifestHooks());
  const cfg = {
    id: 'test-claude', runner: 'claude', contextLimit: 200_000, compactKind: 'work',
    workDir, claudeHome: path.join(root, 'missing-claude-home'), localMcp: false, kimiCu: false,
  };
  const runner = new ClaudeRunner(cfg);
  runner.buildSpawnArgs(null);
  const journal = path.join(workDir, '.mousecrew', 'hooks');
  fs.rmSync(journal, { recursive: true, force: true });
  fs.writeFileSync(journal, 'a file blocks the journal directory');
  const events = [
    hookStarted('j1', 'PreToolUse:Bash', 'PreToolUse'),
    hookResponse('j1', 'PreToolUse:Bash', 'PreToolUse', { exit_code: 1, outcome: 'error', stderr: 'pre-fail\n' }),
    hookStarted('j2', 'PreToolUse:Bash', 'PreToolUse'),
    hookResponse('j2', 'PreToolUse:Bash', 'PreToolUse', { exit_code: 1, outcome: 'error', stderr: 'pre-fail-again\n' }),
  ];
  let all = [];
  for (const event of events) all = all.concat(runner.translate(event));
  await new Promise(resolve => setTimeout(resolve, 300));
  all = all.concat(runner.translate({ type: 'system', subtype: 'status', status: 'x' }));
  const complained = flowTexts(all).filter(text => text.startsWith('工作区 Hook 坏了记不了账：'));
  assert.equal(complained.length, 1, '同一进程两次记账失败也只说一次');
  const ids = all.filter(signal => signal.type === 'flow' && signal.kind === 'process').map(signal => signal.id);
  assert.equal(new Set(ids).size, ids.length, '提示编号不重复');
  const raws = all.filter(signal => signal.type === 'flow' && signal.kind === 'raw' && signal.text.includes('hook_response'));
  assert.equal(raws.length, 2, '灰行照画');
});

test('Windows：找到 bash 就设；她或后台写过同名不盖；找不到、Mac 不设', t => {
  for (const [label, overrides, deps, expectSet] of [
    ['win32 找到设', {}, { platform: 'win32', findGitBash: () => 'C:\\Git\\bin\\bash.exe' }, 'C:\\Git\\bin\\bash.exe'],
    ['win32 cfg.env 里有不盖', { env: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\own\\bash.exe' } }, { platform: 'win32', findGitBash: () => 'C:\\Git\\bin\\bash.exe' }, 'D:\\own\\bash.exe'],
    ['win32 找不到不设', {}, { platform: 'win32', findGitBash: () => { throw new Error('no git bash'); } }, null],
    ['darwin 不设', {}, { platform: 'darwin', findGitBash: () => 'unused' }, null],
  ]) {
    const { workDir, cfg } = fixture(t, overrides);
    writeManifest(workDir, manifestHooks());
    const runner = new ClaudeRunner(cfg, { workspaceHooks: deps });
    const spawn = runner.buildSpawnArgs(null);
    if (expectSet === null) {
      assert.equal(spawn.env?.CLAUDE_CODE_GIT_BASH_PATH, undefined, `${label} 不设`);
    } else if (expectSet === 'D:\\own\\bash.exe') {
      assert.equal(spawn.env?.CLAUDE_CODE_GIT_BASH_PATH, undefined, 'cfg.env 写了壳子这边不盖、也不重复设');
    } else {
      assert.equal(spawn.env.CLAUDE_CODE_GIT_BASH_PATH, expectSet, label);
    }
    fs.rmSync(path.join(workDir, '.agents'), { recursive: true, force: true });
  }
  const { cfg } = fixture(t);
  writeManifest(cfg.workDir, manifestHooks());
  const original = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  process.env.CLAUDE_CODE_GIT_BASH_PATH = 'E:\\backend\\bash.exe';
  try {
    const spawn = new ClaudeRunner(cfg, { workspaceHooks: { platform: 'win32', findGitBash: () => 'C:\\Git\\bin\\bash.exe' } }).buildSpawnArgs(null);
    assert.equal(spawn.env?.CLAUDE_CODE_GIT_BASH_PATH, undefined, '后台环境里有同名不盖');
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
    else process.env.CLAUDE_CODE_GIT_BASH_PATH = original;
  }
});
