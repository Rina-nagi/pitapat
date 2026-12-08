'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fixture = require('./fixtures/workspace-hooks.cjs');
const perms = require('./permission-fixture');
const { workspaceHookBrands, runnerNames } = require('../src/lib/runners');
const match = require('../src/lib/workspace-hook-match');
const piTool = require('../kit/core/hook-dialects/piTool');
const kiroEvent = require('../kit/core/hook-dialects/kiroEvent');
const kiroReply = require('../kit/core/hook-dialects/kiroReply');
const ACP_FAMILIES = require('../src/lib/acp-providers');

const command = (value, extra = {}) => ({ type: 'command', command: value, ...extra });
const group = (matcher, ...hooks) => ({ matcher, hooks });
const route = '/api/workspaces/ws/hooks';

function directorySnapshot(directory) {
  return fs.readdirSync(directory).sort().map(name => ({ name,
    mtime: fs.statSync(path.join(directory, name)).mtimeMs,
    bytes: fs.readFileSync(path.join(directory, name), 'utf8') }));
}

test('本家事实登记键属于runnerNames，只有exec可以缺席，工具名字和回复事实来自真翻译口', () => {
  const names = runnerNames();
  const registered = workspaceHookBrands.runners;
  for (const name of registered) assert.ok(names.includes(name), name);
  assert.deepEqual(names.filter(name => !registered.includes(name) && name !== 'exec'), []);
  const facts = workspaceHookBrands();
  const pi = facts.find(brand => brand.key === 'pi');
  const inputs = { bash: { command: 'echo test', timeout: 1 }, read: { path: 'x' }, write: { path: 'x' },
    edit: { path: 'x', oldText: 'a', newText: 'b' }, grep: {}, find: {}, ls: {}, powershell: {} };
  assert.deepEqual(pi.toolNames, Object.keys(piTool.tools).map(name => piTool(name, inputs[name]).name));
  for (const [key, { description, runtime }] of Object.entries(ACP_FAMILIES)) {
    const acp = facts.find(brand => brand.key === key);
    if (!runtime.hookFacts) { assert.equal(acp, undefined); continue; }
    assert.ok(acp);
    assert.equal(acp.label, description.name);
    const fileInputs = [{ command: 'create', path: 'file', content: 'text' },
      { command: 'strReplace', path: 'file', oldStr: 'old', newStr: 'new' }];
    const samples = { shell: [{}], execute_bash: [{}], write: fileInputs,
      fs_write: [{ command: 'create', path: 'file', file_text: 'text' },
        { command: 'str_replace', path: 'file', old_str: 'old', new_str: 'new' }],
      read: [{ operations: [{ mode: 'Line', path: 'file' }, { mode: 'Directory', path: 'dir' }] }],
      fs_read: [{ operations: [{ mode: 'Line', path: 'file' }, { mode: 'Search', path: 'file', pattern: 'word' }] }],
      glob: [{}], grep: [{}] };
    assert.deepEqual(Object.keys(samples), Object.keys(kiroEvent.tools));
    const translatedNames = Object.entries(samples).flatMap(([tool_name, inputs]) => inputs.flatMap(tool_input =>
      kiroEvent({ hook_event_name: 'PreToolUse', tool_name, tool_input }).events.map(event => event.tool_name)));
    assert.deepEqual(acp.toolNames, [...new Set(translatedNames)]);
    for (const name of ['Write', 'Edit', 'Read', 'glob', 'grep']) assert.ok(acp.toolNames.includes(name), name);
    const reply = kiroReply('PostToolUse', { decision: 'allow', context: 'proof' });
    assert.equal(acp.postToolUseContext, Boolean(reply.stdout));
    assert.equal(acp.postToolUseContext, kiroReply.postToolUseContext);
  }
});

test('真实HTTP按原顺序回五时机、matcher、默认策略、unsupported和各家四态', async t => {
  const h = await fixture(t);
  h.json('.agents/hooks.json', { hooks: {
    SessionStart: [group('startup', command('start'))],
    UserPromptSubmit: [group('', command('prompt', { onFailure: 'block', timeout: 8 }))],
    PreToolUse: [group('*', command('any')), group('Task', command('claude-only')),
      group('Write|Edit', command('write-edit')), group('mcp__service__.*', command('mcp')),
      group('Grep', command('capital')), group('', command('empty')), group('*', { type: 'prompt', prompt: 'decide' })],
    PostToolUse: [group('Bash', command('post'))],
    Stop: [group('', command('stop'))],
    PostToolUseFailure: [group('*', command('unsupported-event'))],
  } });
  const response = await h.call('GET', route);
  assert.equal(response.status, 200);
  const view = response.body;
  assert.deepEqual(view.manifest, { path: '.agents/hooks.json', absolutePath: h.file('.agents/hooks.json'), status: 'ready' });
  assert.deepEqual(view.brands, workspaceHookBrands().map(({ key, label }) => ({ key, label })));
  assert.deepEqual(view.entries.map(entry => entry.command),
    ['start', 'prompt', 'any', 'claude-only', 'write-edit', 'mcp', 'capital', 'empty', 'post', 'stop']);
  const expected = [
    ['runs', 'runs', 'runs'], ['runs', 'runs', 'runs'], ['runs', 'runs', 'runs'],
    ['runs', 'never', 'never'], ['runs', 'runs', 'runs'], ['runs', 'runs', 'never'],
    ['runs', 'never', 'never'], ['runs', 'runs', 'runs'], ['runs', 'runs', 'runs_no_context'], ['runs', 'runs', 'runs'],
  ];
  const acpKeys = Object.keys(ACP_FAMILIES).filter(key => ACP_FAMILIES[key].runtime.hookFacts);
  for (const [index, entry] of view.entries.entries()) {
    assert.equal(entry.brands.claude, expected[index][0], entry.command);
    assert.equal(entry.brands.pi, expected[index][1], entry.command);
    for (const key of acpKeys) assert.equal(entry.brands[key], expected[index][2], entry.command);
    assert.deepEqual(entry.failures, { count: 0, last: null });
  }
  assert.equal(view.entries[0].timeout, null);
  assert.equal(view.entries[0].onFailure, 'allow');
  assert.equal(view.entries[1].timeout, 8);
  assert.equal(view.entries[1].onFailure, 'block');
  assert.deepEqual(view.unsupported, [
    { event: 'PreToolUse', matcher: '*', type: 'prompt', why: 'not_command' },
    { event: 'PostToolUseFailure', matcher: '*', type: 'command', command: 'unsupported-event', why: 'event' },
  ]);
  for (const brand of workspaceHookBrands()) {
    assert.equal(match({ event: 'Unknown', matcher: '.*' }, brand, 'win32'), 'never');
    assert.equal(match({ event: 'PostToolUse', matcher: 'Bash' }, brand, 'win32'),
      brand.platforms.includes('win32') ? 'not_on_platform' : brand.postToolUseContext ? 'runs' : 'runs_no_context');
  }
});

test('没有清单与第3行坏JSON明确分missing/invalid，不泄漏原解析文本，未知工作区404', async t => {
  const h = await fixture(t);
  assert.equal((await h.call('GET', route)).body.manifest.status, 'missing');
  const secret = 'only-the-original-json-keeps-this';
  const raw = `{\n  "hooks": {\n    ${secret}\n  }\n}\n`;
  h.write('.agents/hooks.json', raw);
  assert.ok(fs.readFileSync(h.file('.agents/hooks.json'), 'utf8').includes(secret));
  const response = await h.call('GET', route);
  assert.equal(response.status, 200);
  assert.equal(response.body.manifest.status, 'invalid');
  assert.equal(response.body.manifest.line, 3);
  assert.equal(response.body.manifest.error, 'hooks.json: invalid JSON at line 3');
  assert.equal(JSON.stringify(response.body).includes(secret), false);
  assert.deepEqual((await h.call('GET', '/api/workspaces/missing/hooks')).body,
    { error: '没有这个工作区。', code: 'workspace_not_found' });
});

test('两窗7天坏次精确归并、未归属与未知名字最早一条，坏行明报，读账不改任何文件/mtime', async t => {
  const h = await fixture(t);
  h.json('.agents/hooks.json', { hooks: { PreToolUse: [group('Bash', command('exact command'))], Stop: [group('', command('stop'))] } });
  const at = days => new Date(Date.now() - days * 86400_000).toISOString();
  const row = (days, fields) => ({ time: at(days), event: 'PreToolUse', command: 'exact command', kind: 'failure', detail: 'failed', ...fields });
  const a = [row(8, {}), row(2, {}), row(1, { kind: 'stop_limit' }), row(3, { kind: 'unknown_tool', toolName: 'mystery' }),
    row(1, { command: 'PreToolUse:Bash', detail: 'Claude 没说是哪一条：failed' })];
  const b = [row(0.5, {}), row(4, { kind: 'unknown_tool', toolName: 'mystery' })];
  h.write('.mousecrew/hooks/a.log.jsonl', `${a.map(value => JSON.stringify(value)).join('\n')}\nnot JSON\n`);
  h.write('.mousecrew/hooks/b.log.jsonl', `${b.map(value => JSON.stringify(value)).join('\n')}\n`);
  h.write('.mousecrew/hooks/deleted.log.jsonl', `${JSON.stringify(row(0.25, { event: 'Stop', command: 'stop' }))}\n`);
  h.write('.mousecrew/hooks/a.log.jsonl.seen.json', 'not-a-journal');
  h.write('.mousecrew/hooks/a.log.jsonl.lock', 'not-a-journal');
  const control = h.write('.mousecrew/hooks/control.tmp', 'before-positive');
  const directory = path.dirname(control);
  const beforePositive = directorySnapshot(directory);
  fs.appendFileSync(control, 'after-positive');
  assert.notDeepEqual(directorySnapshot(directory), beforePositive, '快照在已知有写时真会变');
  const before = directorySnapshot(directory);
  const response = await h.call('GET', route);
  assert.equal(response.status, 200);
  assert.deepEqual(directorySnapshot(directory), before);
  const view = response.body;
  assert.equal(view.entries[0].failures.count, 3);
  assert.deepEqual(view.entries[0].failures.last, { time: b[0].time, kind: 'failure', windowId: 'b', windowName: 'B窗口', detail: 'failed' });
  assert.equal(view.entries[1].failures.count, 1);
  assert.equal(view.entries[1].failures.last.windowName, null);
  assert.deepEqual(view.unattributed, [{ event: 'PreToolUse', hookName: 'PreToolUse:Bash', count: 1,
    last: { time: a[4].time, kind: 'failure', windowId: 'a', windowName: 'A窗口', detail: a[4].detail } }]);
  assert.deepEqual(view.unknownTools, [{ toolName: 'mystery', event: 'PreToolUse', firstSeen: b[1].time, windowName: 'B窗口' }]);
  assert.deepEqual(view.journalProblems, [{ windowId: 'a', problem: 'invalid_json at line 6' }]);
});

test('未定位失败与命令同文仍归未归属，确定位的同文失败单独计数', async t => {
  const h = await fixture(t);
  const command = 'PreToolUse:Bash';
  h.json('.agents/hooks.json', { hooks: { PreToolUse: [group('Bash', { type: 'command', command })] } });
  const row = (age, kind, detail) => ({ time: new Date(Date.now() - age).toISOString(),
    event: 'PreToolUse', command, kind, detail });
  const unknown = [row(3000, 'failure', 'Claude 没说是哪一条：error，退 1：first'),
    row(2000, 'stop_limit', 'Claude 没说是哪一条：error，退 2：last')];
  const identified = row(1000, 'failure', 'identified command failed');
  h.write('.mousecrew/hooks/a.log.jsonl', unknown.map(row => JSON.stringify(row)).join('\n') + '\n');
  h.write('.mousecrew/hooks/b.log.jsonl', JSON.stringify(identified) + '\n');
  const response = await h.call('GET', route);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.entries[0].failures, { count: 1,
    last: { time: identified.time, kind: identified.kind, windowId: 'b', windowName: 'B窗口', detail: identified.detail } });
  assert.deepEqual(response.body.unattributed, [{ event: 'PreToolUse', hookName: command, count: 2,
    last: { time: unknown[1].time, kind: unknown[1].kind, windowId: 'a', windowName: 'A窗口', detail: unknown[1].detail } }]);
});

test('非普通账文件与真权限拒读只跳过相应份，问题不假装成没坏、不回500', async t => {
  const h = await fixture(t);
  const file = h.write('.mousecrew/hooks/a.log.jsonl', `${JSON.stringify({ time: new Date().toISOString(), event: 'Stop',
    command: 'bad', kind: 'failure', detail: 'native-read-proof' })}\n`);
  fs.mkdirSync(h.file('.mousecrew/hooks/not-file.log.jsonl'));
  const allowed = await h.call('GET', route);
  assert.equal(allowed.body.unattributed[0].count, 1, '同一份账可读时真能读到行');
  await perms.restrictingAsync(file, 0o000, 0o644, async () => {
    assert.throws(() => fs.readFileSync(file, 'utf8'), error => ['EACCES', 'EPERM'].includes(error.code));
    const denied = await h.call('GET', route);
    assert.equal(denied.status, 200);
    assert.deepEqual(denied.body.journalProblems, [
      { windowId: 'a', problem: 'cannot_read' }, { windowId: 'not-file', problem: 'not_plain_file' },
    ]);
    assert.deepEqual(denied.body.unattributed, []);
    assert.equal(JSON.stringify(denied.body).includes('native-read-proof'), false);
  });
});
