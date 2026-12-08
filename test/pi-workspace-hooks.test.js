const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const WorkspaceHooks = require('../src/lib/workspace-hooks');
const HookHost = require('../kit/core/hooks/HookHost');
const PiRunner = require('../src/lib/runners/pi');
const { isHookHandledError } = require('../src/lib/runners/pi-prompt-reply');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const ShellGroup = require('../kit/core/background/ShellGroup');
const piWorkspaceHooks = require('../src/lib/runners/pi-workspace-hooks');
const TurnRecord = require('../kit/core/hooks/TurnRecord');

const EXTENSION = path.resolve(__dirname, '../kit/pi/workspaceHooks.js');
const SCRIPT = `const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  fs.appendFileSync('events.jsonl', JSON.stringify(event) + '\\n');
  process.stdout.write('context:' + event.hook_event_name);
});
`;

function manifest(events, onFailure) {
  return { hooks: Object.fromEntries(events.map(event => [event, [{ hooks: [
    { type: 'command', command: 'node hook.cjs', ...(onFailure ? { onFailure } : {}) },
  ] }]])) };
}

async function fixture(t, settings, { script = SCRIPT, corrupt, error, reason = 'startup' } = {}) {
  const { root } = temporaryRoot(t);
  const workDir = path.join(root, 'work');
  fs.mkdirSync(path.join(workDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.agents', 'hooks.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(workDir, 'hook.cjs'), script);
  const prepared = new WorkspaceHooks(workDir, 'window').prepare();
  assert.equal(prepared.status, 'ready');
  if (corrupt === 'deleted') fs.unlinkSync(prepared.snapshotPath);
  if (corrupt === 'json') fs.writeFileSync(prepared.snapshotPath, '{');
  if (corrupt === 'schema') fs.writeFileSync(prepared.snapshotPath, '{"hooks":{},"extra":true}');
  const piPath = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const pi = await import(pathToFileURL(piPath).href);
  const loader = new pi.DefaultResourceLoader({
    cwd: workDir, agentDir: path.join(root, 'agent'),
    settingsManager: pi.SettingsManager.inMemory({ packages: [], extensions: [], skills: [], prompts: [], themes: [] }),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [EXTENSION],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  loaded.runtime.flagValues.set('mousecrew-workspace-hooks', JSON.stringify(error ? { error } : {
    snapshotPath: prepared.snapshotPath, journalPath: prepared.journalPath, workDir, mcpServers: ['fixture'],
  }));
  const notices = [], sent = [];
  loaded.runtime.sendMessage = async (...args) => { sent.push(args); };
  const controller = new AbortController();
  const ctx = { ui: { notify: (text, level) => notices.push({ text, level }) },
    sessionManager: { getSessionId: () => 'pi-session' }, signal: controller.signal };
  const emit = (type, event = {}) => loaded.extensions[0].handlers.get(type)[0]({ ...event, type }, ctx);
  await emit('session_start', { reason });
  const rows = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { root, workDir, prepared, notices, sent, controller, emit,
    events: () => rows(path.join(workDir, 'events.jsonl')), journal: () => rows(prepared.journalPath) };
}

function spawnFixture(t, settings) {
  const { root } = temporaryRoot(t);
  fs.mkdirSync(path.join(root, '.agents'));
  fs.writeFileSync(path.join(root, '.agents', 'hooks.json'), JSON.stringify(settings));
  const mcp = { path: path.join(root, 'mcp.json'), serverNames: ['fixture'], appServerNames: [] };
  const runner = new PiRunner({ id: 'window', workDir: root, permissions: 'never', compactKind: 'work',
    pi: { args: [], extensions: [], command: ['pi'], provider: 'fixture', model: 'fixture',
      sessionDir: path.join(root, 'sessions') } }, { createMcpConfig: () => ({ pi: () => mcp }) });
  const hooks = args => JSON.parse(args[args.indexOf('--mousecrew-workspace-hooks') + 1]);
  return { root, runner, mcp, hooks };
}

const call = { toolName: 'bash', toolCallId: 'call-1', input: { command: 'echo harmless' } };

test('Pi spawn prepares the complete snapshot and mounts its extension with the same MCP names', t => {
  const settings = manifest(['SessionStart', 'PreToolUse']);
  const f = spawnFixture(t, settings);
  const args = f.runner.buildSpawnArgs(null).args;
  assert.equal(f.runner.toolExecutionMayPrecedeSignal, false);
  assert.equal(Reflect.set(f.runner, 'toolExecutionMayPrecedeSignal', true), false);
  const index = args.indexOf(EXTENSION);
  assert.deepEqual(args.slice(index - 1, index + 2), ['-e', EXTENSION, '--mousecrew-workspace-hooks']);
  const prepared = f.hooks(args);
  assert.deepEqual(prepared, { snapshotPath: path.join(f.root, '.mousecrew', 'hooks', 'window.json'),
    journalPath: path.join(f.root, '.mousecrew', 'hooks', 'window.log.jsonl'), workDir: path.resolve(f.root),
    mcpServers: f.mcp.serverNames });
  assert.deepEqual(JSON.parse(fs.readFileSync(prepared.snapshotPath, 'utf8')), settings);
});

test('Pi spawn mounts only the error payload when the manifest is invalid', t => {
  const f = spawnFixture(t, { hooks: {}, unsupported: true });
  const hooks = f.hooks(f.runner.buildSpawnArgs(null).args);
  assert.deepEqual(Object.keys(hooks), ['error']);
  assert.equal(typeof hooks.error, 'string');
  assert.ok(hooks.error.length > 0);
});

test('Pi hook preparation rejects a linked .mousecrew directory without writing outside', t => {
  const f = spawnFixture(t, manifest(['PreToolUse']));
  assert.ok(f.runner.buildSpawnArgs(null).args.includes(EXTENSION));
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.renameSync(path.join(f.root, '.mousecrew'), path.join(f.root, 'saved-mousecrew'));
  fs.symlinkSync(outside, path.join(f.root, '.mousecrew'), process.platform === 'win32' ? 'junction' : 'dir');
  const hooks = f.hooks(piWorkspaceHooks(f.runner, f.mcp, false));
  assert.deepEqual(Object.keys(hooks), ['error']);
  assert.match(hooks.error, /snapshot unavailable/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('Pi handoff prewrite skips prepare and preserves the foreground snapshot and journal bytes', t => {
  const f = spawnFixture(t, manifest(['SessionStart']));
  const prepared = f.hooks(f.runner.buildSpawnArgs(null).args);
  fs.writeFileSync(prepared.journalPath, 'foreground-journal\n');
  const before = [prepared.snapshotPath, prepared.journalPath].map(file => fs.readFileSync(file));
  t.mock.method(WorkspaceHooks.prototype, 'prepare', () => { throw new Error('prewrite called prepare'); });
  const args = f.runner.buildSpawnArgs(null, null, null, null, null, null, true).args;
  assert.equal(args.includes(EXTENSION), false);
  assert.equal(args.includes('--mousecrew-workspace-hooks'), false);
  assert.deepEqual([prepared.snapshotPath, prepared.journalPath].map(file => fs.readFileSync(file)), before);
});

test('handled prompt replies immediately fail only their own turn or command interjection', () => {
  const runner = new PiRunner({ id: 'window', workDir: process.cwd() });
  const proc = createFakeProcess({ input: 'json' });
  const writes = proc.written;
  let written = 0;
  runner.write(proc, 'blocked opener', [], () => written++);
  const reply = id => runner.translate({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'handled' } });
  assert.deepEqual(reply('other'), []);
  assert.deepEqual(reply(writes[0].id), [{ type: 'failure', message: '工作区 Hook 拦下了这条消息' }]);
  assert.equal(written, 1);
  const id = runner.interject(proc, 'blocked command', [], { command: 'fixture' });
  assert.deepEqual(reply(id), [{ type: 'interjection:undelivered', text: 'blocked command', interjectionId: id,
    reason: '工作区 Hook 拦下了这条消息' }]);
  runner.write(proc, 'accepted', [], () => written++);
  assert.deepEqual(runner.translate({ type: 'response', command: 'prompt', id: writes.at(-1).id, success: true,
    data: { disposition: 'started' } }), [{ type: 'prompt:accepted' }]);
  assert.equal(written, 2);
});

test('a handled turn acknowledges one hook error and a duplicate reply never acknowledges again', () => {
  const runner = new PiRunner({ id: 'window', workDir: process.cwd() });
  const proc = createFakeProcess({ input: 'json' });
  const acknowledgements = [];
  runner.write(proc, 'blocked opener', [], (...args) => acknowledgements.push(args));
  const handled = { type: 'response', command: 'prompt', id: proc.written[0].id,
    success: true, data: { disposition: 'handled' } };
  assert.deepEqual(runner.translate(handled), [{ type: 'failure', message: '工作区 Hook 拦下了这条消息' }]);
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].length, 1);
  const error = acknowledgements[0][0];
  assert.ok(error instanceof Error);
  assert.equal(isHookHandledError(error), true);
  assert.equal(isHookHandledError(new Error('ordinary write failure')), false);
  assert.equal(error.message, '工作区 Hook 拦下了这条消息');
  runner.translate(handled);
  assert.equal(acknowledgements.length, 1);
  runner.write(proc, 'accepted', [], (...args) => acknowledgements.push(args));
  runner.translate({ type: 'response', command: 'prompt', id: proc.written.at(-1).id, success: true,
    data: { disposition: 'started' } });
  assert.deepEqual(acknowledgements[1], []);
});

test('ordinary handled input removes its matching id and preserves following physical echo delivery', () => {
  const runner = new PiRunner({ id: 'window', workDir: process.cwd() });
  const proc = createFakeProcess({ input: 'json' });
  const echo = text => runner.translate({ type: 'message_start', message: { role: 'user', content: text } });
  runner.write(proc, 'opener');
  echo('opener');
  assert.equal(runner.interject(proc, 'kept first'), null);
  assert.equal(runner.interject(proc, 'blocked second'), null);
  assert.equal(runner.interject(proc, 'accepted third'), null);
  const response = (id, disposition) => runner.translate({ type: 'response', command: 'prompt', id,
    success: true, data: { disposition } });
  assert.deepEqual(response('unrelated', 'handled'), []);
  assert.deepEqual(response(proc.written[2].id, 'handled'), [{ type: 'interjection:undelivered',
    text: 'blocked second', reason: '工作区 Hook 拦下了这条消息' }]);
  assert.deepEqual(response(proc.written[2].id, 'handled'), []);
  assert.deepEqual(response(proc.written[1].id, 'queued'), []);
  assert.deepEqual(response(proc.written[3].id, 'queued'), []);
  assert.deepEqual(echo('kept first'), [{ type: 'interjection:delivered', text: 'kept first' }]);
  assert.deepEqual(echo('accepted third'), [{ type: 'interjection:delivered', text: 'accepted third' }]);
});

test('Pi adapter supplies MCP server names and journals unknown native tool names unchanged', async t => {
  const f = await fixture(t, manifest(['PreToolUse']));
  await f.emit('tool_call', { toolName: 'mcp', toolCallId: 'proxy',
    input: { server: 'fixture', tool: 'hello', args: { greeting: 'kept' } } });
  await f.emit('tool_call', { toolName: 'surprise', toolCallId: 'unknown', input: { untouched: true } });
  const events = f.events();
  assert.equal(events[0].tool_name, 'mcp__fixture__hello');
  assert.deepEqual(events[0].tool_input, { greeting: 'kept' });
  assert.equal(events[1].tool_name, 'surprise');
  assert.deepEqual(events[1].tool_input, { untouched: true });
  assert.deepEqual(f.journal().filter(row => row.kind === 'unknown_tool').map(row => row.toolName), ['surprise']);
});

test('workspace hooks load through real Pi and inject startup plus idle input once', async t => {
  const f = await fixture(t, manifest(['SessionStart', 'UserPromptSubmit']), { reason: 'resume' });
  assert.equal(await f.emit('input', { text: 'hello', source: 'rpc' }), undefined);
  const first = await f.emit('before_agent_start');
  assert.equal(first.message.content, 'context:SessionStart\ncontext:UserPromptSubmit');
  assert.equal(first.message.display, false);
  assert.equal(await f.emit('before_agent_start'), undefined);
  assert.deepEqual(f.events().map(event => event.hook_event_name), ['UserPromptSubmit', 'SessionStart']);
  assert.equal(f.events()[1].source, 'resume');
  assert.equal(f.events()[1].session_id, 'pi-session');
});

for (const reason of ['startup', 'new', 'fork', 'reload']) {
  test(`SessionStart maps native ${reason} to startup in the real script stdin`, async t => {
    const f = await fixture(t, manifest(['SessionStart']), { reason });
    await f.emit('before_agent_start');
    assert.equal(f.events().length, 1);
    assert.equal(f.events()[0].hook_event_name, 'SessionStart');
    assert.equal(f.events()[0].source, 'startup');
  });
}

test('ordinary interjection echo settles its own text before an earlier hook rejects', () => {
  const runner = new PiRunner({ id: 'window', workDir: process.cwd() });
  const proc = createFakeProcess({ input: 'json' });
  const echo = text => runner.translate({ type: 'message_start', message: { role: 'user', content: text } });
  runner.write(proc, 'opener');
  echo('opener');
  assert.equal(runner.interject(proc, 'slow blocked'), null);
  assert.equal(runner.interject(proc, 'fast allowed'), null);
  assert.deepEqual(echo('fast allowed'), [{ type: 'interjection:delivered', text: 'fast allowed' }]);
  assert.deepEqual(runner.translate({ type: 'response', command: 'prompt', id: proc.written[1].id,
    success: true, data: { disposition: 'handled' } }), [{ type: 'interjection:undelivered',
    text: 'slow blocked', reason: '工作区 Hook 拦下了这条消息' }]);
  assert.deepEqual(runner.pendingInterjections, []);
});

test('streaming input context uses the same delivery mode immediately, never next turn', async t => {
  const f = await fixture(t, manifest(['UserPromptSubmit']));
  for (const streamingBehavior of ['steer', 'followUp']) {
    assert.equal(await f.emit('input', { text: 'hello', source: 'rpc', streamingBehavior }), undefined);
    assert.equal(f.sent.at(-1)[0].content, 'context:UserPromptSubmit');
    assert.deepEqual(f.sent.at(-1)[1], { deliverAs: streamingBehavior });
  }
  assert.equal(f.sent.length, 2);
  assert.equal(await f.emit('before_agent_start'), undefined);
});

test('extension input skips UserPromptSubmit while real rpc input runs it', async t => {
  const f = await fixture(t, manifest(['UserPromptSubmit']));
  await f.emit('input', { text: 'control', source: 'rpc' });
  assert.equal(f.events().length, 1);
  assert.equal(await f.emit('input', { text: 'extension', source: 'extension' }), undefined);
  assert.equal(f.events().length, 1);
});

test('script blocks become native tool_call and input replies, and input includes its reason notice', async t => {
  const script = SCRIPT.replace("process.stdout.write('context:' + event.hook_event_name);",
    "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'not this one' }));");
  const f = await fixture(t, manifest(['PreToolUse', 'UserPromptSubmit']), { script });
  assert.deepEqual(await f.emit('tool_call', call), { block: true, reason: 'not this one' });
  assert.deepEqual(await f.emit('input', { text: 'no', source: 'rpc' }), { action: 'handled' });
  const notice = { text: '工作区 Hook 拦下了这条消息：not this one', level: 'warning' };
  assert.deepEqual(f.notices, [notice]);
  assert.deepEqual(await f.emit('input', { text: 'another', source: 'rpc' }), { action: 'handled' });
  assert.deepEqual(f.notices, [notice, notice], 'each blocked input reports its own refusal');
});

const EDIT_GATE = `const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  fs.appendFileSync('events.jsonl', JSON.stringify(event) + '\\n');
  if (String(event.tool_input.new_string).includes('TRIP')) process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'tripped by ' + event.tool_input.new_string } }));
});
`;

async function editGate(t) {
  const settings = { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node hook.cjs' }] }] } };
  const f = await fixture(t, settings, { script: EDIT_GATE });
  const edit = (id, ...texts) => f.emit('tool_call', { toolName: 'edit', toolCallId: id,
    input: { path: 'a.txt', edits: texts.map((newText, index) => ({ oldText: `old-${index}`, newText })) } });
  return { f, edit };
}

test('a Pi edit with several changes runs Claude-shaped Edit hooks once per change and blocks when any change trips one', async t => {
  const { f, edit } = await editGate(t);
  assert.deepEqual(await edit('second', 'safe', 'TRIP-2'), { block: true, reason: 'tripped by TRIP-2' });
  assert.deepEqual(f.events().map(event => [event.tool_name, event.tool_input, event.tool_use_id]), [
    ['Edit', { file_path: 'a.txt', old_string: 'old-0', new_string: 'safe' }, 'second'],
    ['Edit', { file_path: 'a.txt', old_string: 'old-1', new_string: 'TRIP-2' }, 'second'],
  ]);
  assert.deepEqual(await edit('both', 'TRIP', 'TRIP'), { block: true, reason: 'tripped by TRIP' });
  assert.equal(await edit('none', 'safe', 'also safe'), undefined);
  assert.equal(f.events().length, 6);
});

test('a Pi edit with several changes blocks with only the blocking reasons; an allowed broken change only warns', async t => {
  const run = HookHost.prototype.run;
  t.mock.method(HookHost.prototype, 'run', async function (event, options) {
    if (event.tool_input?.new_string === 'journal fails') throw new Error('journal failed');
    return run.call(this, event, options);
  });
  const { f, edit } = await editGate(t);
  assert.deepEqual(await edit('mixed', 'journal fails', 'TRIP-2'), { block: true, reason: 'tripped by TRIP-2' });
  assert.deepEqual(f.notices, [{ level: 'warning', text: '钩子坏了：journal failed' }]);
});

test('a Pi edit with several changes runs PostToolUse hooks once per change and joins their distinct context', async t => {
  const script = SCRIPT.replace(`'context:' + event.hook_event_name`, `'saw ' + event.tool_input.new_string`);
  const f = await fixture(t, manifest(['PostToolUse']), { script });
  const edited = [{ type: 'text', text: 'edited' }];
  const result = (id, ...texts) => f.emit('tool_result', { toolName: 'edit', toolCallId: id, content: edited, details: {},
    isError: false, input: { path: 'a.txt', edits: texts.map((newText, index) => ({ oldText: `old-${index}`, newText })) } });
  assert.deepEqual((await result('two', 'one', 'two')).content, [...edited, { type: 'text', text: 'saw one\nsaw two' }]);
  assert.deepEqual(f.events().map(event => [event.tool_name, event.tool_input.new_string, event.tool_use_id, event.tool_response]), [
    ['Edit', 'one', 'two', { content: edited, details: {}, isError: false }],
    ['Edit', 'two', 'two', { content: edited, details: {}, isError: false }],
  ]);
  assert.deepEqual((await result('same', 'same', 'same')).content, [...edited, { type: 'text', text: 'saw same' }]);
});

test('PostToolUse context preserves structuredContent at the extension handler', async t => {
  const f = await fixture(t, manifest(['PostToolUse']));
  const structuredContent = { rows: [{ keep: true }] };
  const native = { ...call, content: [{ type: 'text', text: 'original' }], details: { exitCode: 0 },
    structuredContent, isError: false };
  const result = await f.emit('tool_result', native);
  assert.equal(result.structuredContent, structuredContent);
  assert.deepEqual(result.content, [...native.content, { type: 'text', text: 'context:PostToolUse' }]);
});

for (const corrupt of ['deleted', 'json', 'schema']) {
  test(`bad snapshot ${corrupt} disables only workspace hooks and notifies without throwing`, async t => {
    const f = await fixture(t, manifest(['PreToolUse', 'UserPromptSubmit']), { corrupt });
    assert.equal(await f.emit('tool_call', call), undefined);
    assert.equal(await f.emit('input', { text: 'hello', source: 'rpc' }), undefined);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0].text, /^工作区 Hook 没挂上：/);
    assert.deepEqual(f.events(), []);
  });
}

test('prepare invalid flag warns once and never runs any event', async t => {
  const f = await fixture(t, manifest(['PreToolUse']), { error: 'snapshot unavailable' });
  assert.deepEqual(f.notices, [{ level: 'warning', text: '工作区 Hook 清单读不了：snapshot unavailable。这扇窗口没挂工作区的 Hook，改好以后下次起窗口生效' }]);
  assert.equal(await f.emit('tool_call', call), undefined);
  assert.deepEqual(f.events(), []);
});

for (const onFailure of ['block', undefined]) {
  test(`journal gate rejects a replaced directory and follows ${onFailure || 'allow'} policy`, async t => {
    const f = await fixture(t, manifest(['PreToolUse'], onFailure), { script: 'process.exit(7);\n' });
    await f.emit('tool_call', call);
    assert.equal(f.journal().filter(row => row.kind === 'failure').length, 1);
    const outside = path.join(f.root, 'outside');
    fs.mkdirSync(outside);
    const directory = path.dirname(f.prepared.journalPath);
    fs.renameSync(directory, path.join(f.workDir, 'saved-hooks'));
    fs.symlinkSync(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
    const result = await f.emit('tool_call', call);
    if (onFailure === 'block') {
      assert.equal(result.block, true);
      assert.match(result.reason, /钩子坏了：workspace hooks:/);
    } else assert.equal(result, undefined);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0].text, /钩子坏了：workspace hooks:/);
  });
}

test('host.run throw uses any selected block entry, otherwise allows, and deduplicates notices', async t => {
  t.mock.method(HookHost.prototype, 'run', async () => { throw new Error('journal failed'); });
  for (const block of [true, false]) {
    const settings = manifest(['PreToolUse']);
    settings.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'node hook.cjs', ...(block ? { onFailure: 'block' } : {}) });
    const f = await fixture(t, settings);
    for (let index = 0; index < 2; index++) {
      const reply = await f.emit('tool_call', call);
      assert.deepEqual(reply, block ? { block: true, reason: '钩子坏了：journal failed' } : undefined);
    }
    assert.deepEqual(f.notices, [{ level: 'warning', text: '钩子坏了：journal failed' }]);
  }
});

test('Stop preserves earlier entries, continues three times, records the fourth, and resets next run', async t => {
  const script = SCRIPT.replace("process.stdout.write('context:' + event.hook_event_name);",
    "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'continue working' }));");
  const f = await fixture(t, manifest(['Stop']), { script });
  const prior = { type: 'custom', customType: 'earlier', data: { keep: true } };
  await f.emit('message_end', { message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'private' }, { type: 'text', text: 'last model text' },
  ] } });
  for (let index = 0; index < 4; index++) {
    const reply = await f.emit('agent_before_settle', { outcome: 'completed', entries: [prior] });
    if (index === 3) assert.equal(reply, undefined);
    else {
      assert.equal(reply.continue, true);
      assert.deepEqual(reply.entries[0], prior);
      assert.equal(reply.entries[1].content, 'continue working');
    }
  }
  assert.deepEqual(f.events().map(event => event.stop_hook_active), [false, true, true, true]);
  assert.deepEqual(f.events().map(event => event.last_assistant_message), Array(4).fill('last model text'));
  const limits = f.journal().filter(row => row.kind === 'stop_limit');
  assert.equal(limits.length, 1);
  assert.equal(limits[0].command, 'node hook.cjs');
  await f.emit('agent_settled');
  const again = await f.emit('agent_before_settle', { outcome: 'completed', entries: [] });
  assert.equal(again.continue, true);
  assert.equal(f.events().at(-1).stop_hook_active, false);
  for (const outcome of ['aborted', 'error']) assert.equal(await f.emit('agent_before_settle', { outcome, entries: [] }), undefined);
  assert.equal(f.events().length, 5);
});

test('aborting PreToolUse stops the real SIGTERM-ignoring descendant and adds no journal entry', { timeout: 30000 }, async t => {
  const grandchild = "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync('ready.tmp',JSON.stringify(process.pid));fs.renameSync('ready.tmp','ready.json');setInterval(()=>{},1000);";
  const script = `const { spawn } = require('node:child_process');
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  if (JSON.parse(input).tool_input.command === 'control') process.exit(7);
  spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] });
});
`;
  const groups = [];
  const start = ShellGroup.start;
  t.mock.method(ShellGroup, 'start', (...args) => { const group = start(...args); groups.push(group); return group; });
  t.after(async () => { for (const group of groups) await group.stop(); });
  const f = await fixture(t, manifest(['PreToolUse'], 'block'), { script });
  await f.emit('tool_call', { ...call, input: { command: 'control' } });
  const before = f.journal();
  assert.equal(before.length, 1, 'uncancelled failure is recorded as a positive control');
  const pending = f.emit('tool_call', call);
  t.after(async () => { f.controller.abort(); await pending; });
  const marker = path.join(f.workDir, 'ready.json');
  let deadline = Date.now() + 10000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(marker), true, 'real grandchild reached SIGTERM handler registration');
  const pid = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const alive = () => {
    if (process.platform === 'linux') {
      try { if (fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')) return false; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  assert.equal(alive(), true);
  f.controller.abort();
  assert.equal(await pending, undefined);
  deadline = Date.now() + 10000;
  while (alive() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(alive(), false, 'SIGTERM-ignoring grandchild survived cancellation');
  assert.deepEqual(f.journal(), before, 'cancellation adds no entry to the proven journal');
});

test('real script receives no window access names, while Pi environment and ordinary variables remain', async t => {
  const parentPath = process.env.PATH;
  const names = ['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE',
    'MOUSECREW_RECALL_HOME', 'mousecrew_token', 'Mousecrew_Recall_Home'];
  const saved = Object.fromEntries([...names, 'HOOK_ORDINARY'].map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  for (const key of names) process.env[key] = 'fake-value';
  process.env.HOOK_ORDINARY = 'ordinary-kept';
  const script = `const fs = require('node:fs');
const names = ${JSON.stringify(names)};
fs.writeFileSync('environment.json', JSON.stringify({
  access: Object.fromEntries(names.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
  path: process.env.PATH, project: process.env.CLAUDE_PROJECT_DIR, ordinary: process.env.HOOK_ORDINARY,
}));
process.stdin.resume();
`;
  const { shellQuote } = require('./shell-quote');
  const command = `${shellQuote(process.execPath.replaceAll('\\', '/'))} hook.cjs`;
  const settings = manifest(['PreToolUse']);
  settings.hooks.PreToolUse[0].hooks[0].command = command;
  const f = await fixture(t, settings, { script });
  const control = ShellGroup.start(command, {
    cwd: f.workDir, env: process.env, stdio: 'pipe', directory: require('node:os').tmpdir(),
  });
  t.after(async () => {
    if (control.child.exitCode === null && control.child.signalCode === null) await control.stop();
  });
  const closed = require('node:events').once(control.child, 'close');
  control.child.stdin.end();
  assert.equal((await closed)[0], 0);
  const expectedPath = JSON.parse(fs.readFileSync(path.join(f.workDir, 'environment.json'), 'utf8')).path;
  assert.ok(expectedPath);
  assert.equal(await f.emit('tool_call', call), undefined);
  const env = JSON.parse(fs.readFileSync(path.join(f.workDir, 'environment.json'), 'utf8'));
  assert.deepEqual(env.access, {});
  assert.equal(env.path, expectedPath);
  assert.equal(env.project, f.workDir);
  assert.equal(env.ordinary, 'ordinary-kept');
  for (const key of names) assert.equal(process.env[key], 'fake-value');
  assert.equal(process.env.PATH, parentPath);
});

const TURN_SCRIPT = `const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  fs.appendFileSync('events.jsonl', JSON.stringify(event) + '\\n');
  if (event.hook_event_name === 'PreToolUse' && String(event.tool_input.command).includes('REFUSE')) {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: 'refused by pre' }));
  }
  if (event.hook_event_name === 'Stop') {
    const rows = event.transcript_path
      ? fs.readFileSync(event.transcript_path, 'utf8').trim().split('\\n').map(line => JSON.parse(line)) : null;
    fs.appendFileSync('seen.jsonl', JSON.stringify({ path: event.transcript_path ?? null, rows }) + '\\n');
    if (!event.stop_hook_active) process.stdout.write(JSON.stringify({ decision: 'block', reason: 'STOP-REASON keep going' }));
  }
});
`;
const said = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } });
const settle = f => f.emit('agent_before_settle', { outcome: 'completed', entries: [] });
const seen = f => {
  const file = path.join(f.workDir, 'seen.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};
const recordRows = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const shape = row => [row.type, row.message.role, row.message.content];

test('pi 收尾钩子读到这一轮记录：她一句、两次工具（一次被拦）、收尾拦一次再收尾；下一轮从头写、换 uuid', async t => {
  const f = await fixture(t, manifest(['UserPromptSubmit', 'PreToolUse', 'Stop']), { script: TURN_SCRIPT });
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  await f.emit('input', { text: '她的第一句', source: 'rpc' });
  assert.equal(await f.emit('tool_call', { toolName: 'bash', toolCallId: 'call-1', input: { command: 'echo one' } }), undefined);
  assert.deepEqual(await f.emit('tool_call', { toolName: 'bash', toolCallId: 'call-2', input: { command: 'REFUSE two' } }),
    { block: true, reason: 'refused by pre' });
  await f.emit('message_end', said('first ending'));
  assert.equal((await settle(f)).continue, true);
  await f.emit('message_end', said('second ending'));
  assert.equal(await settle(f), undefined);
  const stops = seen(f), pre = f.events().filter(event => event.hook_event_name === 'PreToolUse');
  assert.deepEqual(stops.map(stop => stop.path), [file, file]);
  const rows = stops[1].rows;
  assert.deepEqual(rows.map(shape), [
    ['user', 'user', '她的第一句'],
    ['assistant', 'assistant', [{ type: 'tool_use', id: 'call-1', name: pre[0].tool_name, input: pre[0].tool_input }]],
    ['assistant', 'assistant', [{ type: 'tool_use', id: 'call-2', name: pre[1].tool_name, input: pre[1].tool_input }]],
    ['assistant', 'assistant', [{ type: 'text', text: 'first ending' }]],
    ['assistant', 'assistant', [{ type: 'text', text: 'second ending' }]],
  ]);
  assert.deepEqual(pre.map(event => [event.tool_name, event.tool_input]), [['Bash', { command: 'echo one' }], ['Bash', { command: 'REFUSE two' }]]);
  assert.deepEqual(stops[0].rows, rows.slice(0, 4));
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), ['type', 'uuid', 'sessionId', 'timestamp', 'message']);
    assert.equal(row.sessionId, 'pi-session');
    assert.ok(!Number.isNaN(Date.parse(row.timestamp)));
  }
  assert.equal(new Set(rows.map(row => row.uuid)).size, rows.length);
  assert.ok(!JSON.stringify(rows).includes('STOP-REASON'));
  await f.emit('agent_settled');
  assert.deepEqual(recordRows(file), rows);
  await f.emit('input', { text: '第二句', source: 'rpc' });
  const next = recordRows(file);
  assert.deepEqual(next.map(shape), [['user', 'user', '第二句']]);
  assert.notEqual(next[0].uuid, rows[0].uuid);
  await f.emit('message_end', said('third'));
  await settle(f);
  assert.deepEqual(seen(f).at(-1).rows.map(shape), [['user', 'user', '第二句'], ['assistant', 'assistant', [{ type: 'text', text: 'third' }]]]);
});

test('pi 同一轮插话（steer、followUp）各加一行 user、前面的工具还在；extension 起的一轮收尾不带记录', async t => {
  const f = await fixture(t, manifest(['Stop']), { script: TURN_SCRIPT });
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  await f.emit('input', { text: '先做这个', source: 'rpc' });
  await f.emit('tool_call', { toolName: 'bash', toolCallId: 'call-1', input: { command: 'echo one' } });
  await f.emit('input', { text: '插一句', source: 'rpc', streamingBehavior: 'steer' });
  await f.emit('input', { text: '再跟一句', source: 'rpc', streamingBehavior: 'followUp' });
  await f.emit('message_end', said('done'));
  assert.equal((await settle(f)).continue, true);
  const rows = seen(f)[0].rows;
  assert.deepEqual(rows.map(shape), [
    ['user', 'user', '先做这个'],
    ['assistant', 'assistant', [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'echo one' } }]],
    ['user', 'user', '插一句'],
    ['user', 'user', '再跟一句'],
    ['assistant', 'assistant', [{ type: 'text', text: 'done' }]],
  ]);
  assert.equal(new Set(rows.map(row => row.uuid)).size, rows.length);
  await settle(f);
  await f.emit('agent_settled');
  const before = fs.readFileSync(file, 'utf8');
  await f.emit('input', { text: 'extension turn', source: 'extension' });
  await f.emit('tool_call', { toolName: 'bash', toolCallId: 'call-9', input: { command: 'echo ext' } });
  await f.emit('message_end', said('ext done'));
  await settle(f);
  const last = seen(f).at(-1);
  assert.deepEqual([last.path, last.rows], [null, null]);
  assert.equal(f.events().at(-1).hook_event_name, 'Stop');
  assert.equal(Object.hasOwn(f.events().at(-1), 'transcript_path'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('pi 记录写入门拒（hooks 目录被换成链接）时收尾不带路径，门外那份不动', async t => {
  const f = await fixture(t, manifest(['Stop']), { script: TURN_SCRIPT });
  const file = TurnRecord.beside(f.prepared.snapshotPath);
  await f.emit('input', { text: '第一轮', source: 'rpc' });
  await f.emit('message_end', said('one'));
  await settle(f);
  await settle(f);
  await f.emit('agent_settled');
  assert.equal(seen(f)[0].path, file);
  const directory = path.dirname(file), outside = path.join(f.root, 'outside');
  fs.cpSync(directory, outside, { recursive: true });
  const outsideRecord = path.join(outside, path.basename(file)), before = fs.readFileSync(outsideRecord, 'utf8');
  fs.renameSync(directory, `${directory}-old`);
  fs.symlinkSync(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await f.emit('input', { text: '第二轮', source: 'rpc' });
  await f.emit('tool_call', { toolName: 'bash', toolCallId: 'call-2', input: { command: 'echo two' } });
  await f.emit('message_end', said('two'));
  await settle(f);
  const last = seen(f).at(-1);
  assert.deepEqual([last.path, last.rows], [null, null]);
  assert.equal(fs.readFileSync(outsideRecord, 'utf8'), before);
  assert.ok(before.includes('第一轮'));
});

test('pi 清单没有收尾钩子时不建这一轮记录', async t => {
  const f = await fixture(t, manifest(['UserPromptSubmit', 'PreToolUse']));
  await f.emit('input', { text: 'no stop hook', source: 'rpc' });
  await f.emit('tool_call', call);
  assert.equal(f.events().length, 2);
  assert.equal(fs.existsSync(TurnRecord.beside(f.prepared.snapshotPath)), false);
});
