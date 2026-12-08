'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const piTool = require('../kit/core/hook-dialects/piTool');
const piEvent = require('../kit/core/hook-dialects/piEvent');
const piReply = require('../kit/core/hook-dialects/piReply');
const kiroEvent = require('../kit/core/hook-dialects/kiroEvent');
const kiroReply = require('../kit/core/hook-dialects/kiroReply');
const kiroFileHook = require('./fixtures/kiro-file-hook.cjs');

function schemaInput(schema) {
  if (schema.anyOf) return schemaInput(schema.anyOf[0]);
  if (schema.type === 'object') return Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, schemaInput(value)]));
  if (schema.type === 'array') return [schemaInput(schema.items)];
  if (schema.type === 'number' || schema.type === 'integer') return 2;
  if (schema.type === 'boolean') return false;
  return 'probe';
}

test('all built-in tool names and parameter schemas come from the locked pi package and have a translation', async () => {
  const file = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js');
  const { allToolNames, createToolDefinition } = await import(pathToFileURL(file).href);
  const names = new Set();
  for (const name of allToolNames) {
    const definition = createToolDefinition(name, '/test-workspace');
    const input = schemaInput(definition.parameters);
    const native = { type: 'tool_call', toolCallId: 'call-1', toolName: definition.name, input };
    const original = structuredClone(native);
    const translated = piEvent(native, { sessionId: 'pi-session', cwd: '/test-workspace' });
    assert.deepEqual(translated.unknownTools, [], `new pi built-in tool needs a mapping: ${name}`);
    assert.equal(translated.events.length, name === 'edit' ? input.edits.length : 1);
    for (const event of translated.events) {
      assert.equal(event.tool_use_id, 'call-1');
      assert.equal(event.hook_event_name, 'PreToolUse');
      assert.equal(event.transcript_path, undefined);
      if (name === 'bash') assert.equal(event.tool_input.timeout, input.timeout * 1000);
      if (['read', 'write', 'edit'].includes(name)) assert.equal(event.tool_input.file_path, input.path);
      if (['grep', 'find', 'ls', 'powershell'].includes(name)) {
        assert.equal(event.tool_name, name);
        assert.deepEqual(event.tool_input, input);
      }
    }
    names.add(name);
    assert.deepEqual(native, original);
  }
  assert.equal(names.size, allToolNames.size);
});

test('pi edit becomes one single-change Claude Edit per change, never an edits array', () => {
  const one = { file_path: 'file', old_string: 'a', new_string: 'b' };
  const two = { file_path: 'file', old_string: 'c', new_string: 'd' };
  assert.deepEqual(piTool('edit', { path: 'file', edits: [{ oldText: 'a', newText: 'b' }] }), { name: 'Edit', inputs: [one], known: true });
  assert.deepEqual(piTool('edit', { path: 'file', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] }),
    { name: 'Edit', inputs: [one, two], known: true });
  assert.deepEqual(piTool('edit', { path: 'file', oldText: 'a', newText: 'b' }).inputs, [one]);
  for (const type of ['tool_call', 'tool_result']) {
    const native = { type, toolName: 'edit', toolCallId: 'edit-1', content: [], details: {}, isError: false,
      input: { path: 'file', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] } };
    const { events } = piEvent(native, { sessionId: 'pi', cwd: '/test' });
    assert.deepEqual(events.map(event => [event.tool_name, event.tool_input, event.tool_use_id]),
      [['Edit', one, 'edit-1'], ['Edit', two, 'edit-1']]);
    if (type === 'tool_result') assert.deepEqual(events.map(event => event.tool_response), [0, 1].map(() => ({ content: [], details: {}, isError: false })));
  }
});

test('pi proxy MCP and direct MCP use supplied server names; unknown tools pass through unchanged', () => {
  const servers = ['mousecrew', 'mousecrew_crew'];
  for (const input of [
    { server: 'mousecrew_crew', tool: 'thread_show', args: { name: 'test' } },
    { server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_show', args: '{"name":"test"}' },
    { tool: 'mousecrew_crew_thread_show', args: { name: 'test' } },
  ]) assert.deepEqual(piTool('mcp', input, servers), { name: 'mcp__mousecrew_crew__thread_show', inputs: [{ name: 'test' }], known: true });
  assert.deepEqual(piTool('mousecrew_crew_thread_show', { name: 'test' }, servers),
    { name: 'mcp__mousecrew_crew__thread_show', inputs: [{ name: 'test' }], known: true });
  const input = { untouched: true };
  assert.deepEqual(piTool('surprise', input), { name: 'surprise', inputs: [input], known: false });
  const result = piEvent({ type: 'tool_call', toolName: 'surprise', toolCallId: 'x', input }, { sessionId: 'pi', cwd: '/test' });
  assert.deepEqual(result.unknownTools, ['surprise']);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].tool_input, input);
  assert.throws(() => piTool('mcp', { server: 'test', tool: 'call', args: '{private input' }), /invalid MCP args JSON/);
});

test('pi translates the other four events and returns actual extension answer objects', () => {
  const options = { sessionId: 'session', cwd: '/workspace', source: 'resume', stopHookActive: true, lastAssistantMessage: 'done' };
  assert.deepEqual(piEvent({ type: 'session_start', reason: 'resume' }, options).events,
    [{ session_id: 'session', cwd: '/workspace', hook_event_name: 'SessionStart', source: 'resume' }]);
  assert.deepEqual(piEvent({ type: 'input', text: 'hello', source: 'rpc' }, options).events.map(event => event.prompt), ['hello']);
  const nativeResult = { type: 'tool_result', toolName: 'bash', toolCallId: 'id', input: { command: 'echo ok' },
    content: [{ type: 'text', text: 'ok' }], details: { exitCode: 0 }, isError: false };
  assert.deepEqual(piEvent(nativeResult, options).events.map(event => event.tool_response),
    [{ content: nativeResult.content, details: nativeResult.details, isError: false }]);
  assert.deepEqual(piEvent({ type: 'agent_before_settle' }, options).events,
    [{ session_id: 'session', cwd: '/workspace', hook_event_name: 'Stop', stop_hook_active: true, last_assistant_message: 'done' }]);
  const blocked = { decision: 'block', reason: 'reason', context: '' };
  const added = { decision: 'allow', reason: '', context: 'context' };
  assert.deepEqual(piReply('PreToolUse', blocked), { block: true, reason: 'reason' });
  assert.equal(piReply('PreToolUse', added), undefined);
  assert.deepEqual(piReply('UserPromptSubmit', blocked), { action: 'handled' });
  assert.deepEqual(piReply('Stop', blocked), { entries: [{ type: 'custom_message', customType: 'mousecrew-hook', content: 'reason', display: true }], continue: true });
  assert.deepEqual(piReply('SessionStart', added), { message: { customType: 'mousecrew-hook', content: 'context', display: false } });
  assert.deepEqual(piReply('PostToolUse', added, nativeResult), { content: [...nativeResult.content, { type: 'text', text: 'context' }] });
});

const kiroV2 = [
  { hook_event_name: 'agentSpawn', cwd: '/workspace', session_id: 'kiro' },
  { hook_event_name: 'userPromptSubmit', cwd: '/workspace', session_id: 'kiro', prompt: 'hello' },
  { hook_event_name: 'preToolUse', cwd: '/workspace', session_id: 'kiro', tool_name: 'shell', tool_tags: ['shell', '@builtin'],
    tool_input: { command: 'echo probe', __tool_use_purpose: 'Run the requested command' } },
  { hook_event_name: 'postToolUse', cwd: '/workspace', session_id: 'kiro', tool_name: 'shell', tool_tags: ['shell', '@builtin'],
    tool_input: { command: 'echo probe', __tool_use_purpose: 'Run the requested command' },
    tool_response: { items: [{ Json: { exit_status: 'exit status: 0', stdout: 'probe', stderr: '' } }] } },
  { hook_event_name: 'stop', cwd: '/workspace', session_id: 'kiro', assistant_response: 'done' },
];
const kiroV3 = [
  { session_id: 'kiro', hook_event_name: 'SessionStart', cwd: '/workspace' },
  { session_id: 'kiro', hook_event_name: 'UserPromptSubmit', cwd: '/workspace', prompt: 'hello' },
  { session_id: 'kiro', hook_event_name: 'PreToolUse', cwd: '/workspace', tool_name: 'execute_bash',
    tool_input: { command: 'echo probe', description: 'Run the requested command', cwd: null, run_in_background: false, timeout: null } },
  { session_id: 'kiro', hook_event_name: 'PostToolUse', cwd: '/workspace', tool_name: 'execute_bash',
    tool_input: { command: 'echo probe', description: 'Run the requested command', cwd: null, run_in_background: false, timeout: null },
    tool_response: 'Output:\nprobe\n\nExit Code: 0' },
  { session_id: 'kiro', hook_event_name: 'Stop', cwd: '/workspace' },
];

test('measured Kiro v2 p1 and v3 p4 shapes translate to Claude fields without tags or invented tools', () => {
  for (const fixtures of [kiroV2, kiroV3]) {
    const original = structuredClone(fixtures);
    const translated = fixtures.map(native => kiroEvent(native, { stopHookActive: true }));
    assert.ok(translated.every(result => result.events.length === 1 && result.unknownTools.length === 0));
    const events = translated.flatMap(result => result.events);
    assert.deepEqual(events.map(event => event.hook_event_name), ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
    for (const index of [2, 3]) {
      assert.equal(events[index].tool_name, 'Bash');
      assert.equal(events[index].tool_input.description, 'Run the requested command');
      assert.equal(events[index].tool_tags, undefined);
      assert.equal(Object.hasOwn(events[index], 'tool_use_id'), false);
    }
    assert.deepEqual(events[3].tool_response, fixtures[3].tool_response);
    assert.equal(events[4].stop_hook_active, true);
    assert.equal(events[4].last_assistant_message, fixtures[4].assistant_response ?? '');
    assert.deepEqual(fixtures, original);
  }
  assert.deepEqual(kiroEvent({ ...kiroV2[2], tool_name: 'future_tool' }).unknownTools, ['future_tool']);
  assert.deepEqual(kiroEvent({ ...kiroV2[2], tool_name: 'future_tool' }).events[0].tool_input, kiroV2[2].tool_input);
  assert.deepEqual(kiroEvent(kiroV3[2]).events[0].tool_input, kiroV3[2].tool_input);
});

test('Kiro file writes rename each engine’s fields and keep purpose, line numbers and other arguments', () => {
  const cases = [
    ['write', { command: 'create', content: 'whole' }, 'Write', { content: 'whole' }],
    ['fs_write', { command: 'create', file_text: 'old whole' }, 'Write', { content: 'old whole' }],
    ['write', { command: 'strReplace', oldStr: 'before', newStr: 'after', replaceAll: false }, 'Edit',
      { old_string: 'before', new_string: 'after', replace_all: false }],
    ['fs_write', { command: 'str_replace', old_str: 'old', new_str: 'new' }, 'Edit', { old_string: 'old', new_string: 'new' }],
    ['write', { command: 'insert', content: 'insert', insertLine: 0 }, 'Edit', { old_string: '', new_string: 'insert', insertLine: 0 }],
    ['fs_write', { command: 'insert', new_str: 'legacy insert', file_text: 'whole', insert_line: 3 }, 'Edit',
      { old_string: '', new_string: 'legacy insert', insert_line: 3 }],
    ['fs_write', { command: 'append', new_str: 'append', file_text: 'whole' }, 'Edit', { old_string: '', new_string: 'append' }],
    ['fs_write', { command: 'insert', new_str: '', file_text: 'whole' }, 'Edit', { old_string: '', new_string: '' }],
    ['write', { command: 'insert', content: '', newStr: 'unused' }, 'Edit', { old_string: '', new_string: '' }],
  ];
  for (const [tool, input, name, expected] of cases) {
    const native = kiroFileHook(tool, { path: '/file.txt', summary: 'keep summary', ...input });
    const original = structuredClone(native);
    const translated = kiroEvent(native);
    assert.deepEqual(translated.unknownTools, []);
    assert.equal(translated.events.length, 1);
    const [event] = translated.events;
    assert.equal(event.tool_name, name);
    assert.equal(Object.hasOwn(event, 'tool_use_id'), false);
    assert.deepEqual(event.tool_input, { file_path: '/file.txt', __tool_use_purpose: native.tool_input.__tool_use_purpose,
      summary: 'keep summary', ...expected });
    assert.deepEqual(native, original);
  }
});

test('Kiro read splits operations and each image in order for Pre and Post, without invented ids and sharing response', () => {
  for (const tool of ['read', 'fs_read']) for (const phase of ['preToolUse', 'postToolUse']) {
    const operations = [{ mode: 'Line', path: 'first', offset: 0, limit: 4 }, { mode: 'Line', path: 'second' },
      { mode: 'Image', image_paths: ['one.png', 'two.png'] }, { mode: 'Directory', path: 'dir', depth: 2 }];
    if (tool === 'fs_read') operations.push({ mode: 'Search', path: 'old', pattern: 'word', context_lines: 3 });
    const native = kiroFileHook(tool, { operations }, phase), original = structuredClone(native);
    const { events, unknownTools } = kiroEvent(native);
    assert.deepEqual(unknownTools, []);
    assert.deepEqual(events.map(event => [event.tool_name, event.tool_input]), [
      ['Read', { file_path: 'first', offset: 0, limit: 4 }], ['Read', { file_path: 'second' }],
      ['Read', { file_path: 'one.png' }], ['Read', { file_path: 'two.png' }],
      [tool, operations[3]], ...tool === 'fs_read' ? [[tool, operations[4]]] : [],
    ]);
    assert.ok(events.every(event => !Object.hasOwn(event, 'tool_use_id')));
    if (phase === 'postToolUse') assert.ok(events.every(event => event.tool_response === native.tool_response));
    assert.deepEqual(native, original);
  }
  for (const tool of ['glob', 'grep']) {
    const native = kiroFileHook(tool, { pattern: 'word', path: 'dir' });
    const translated = kiroEvent(native);
    assert.deepEqual(translated.unknownTools, []);
    assert.equal(translated.events[0].tool_name, tool);
    assert.equal(translated.events[0].tool_input, native.tool_input);
  }
});

test('Kiro blocks tools with exit 2 but continues Stop only with exit 0 and block JSON', () => {
  const blocked = { decision: 'block', reason: 'do more', context: '' };
  assert.deepEqual(kiroReply('PreToolUse', blocked), { code: 2, stdout: '', stderr: 'do more' });
  assert.deepEqual(kiroReply('Stop', blocked), { code: 0, stdout: '{"decision":"block","reason":"do more"}', stderr: '' });
  assert.deepEqual(kiroReply('SessionStart', { decision: 'allow', reason: '', context: 'context' }), { code: 0, stdout: 'context', stderr: '' });
  assert.equal(kiroReply('PostToolUse', { decision: 'allow', reason: '', context: 'not delivered by Kiro' }).stdout, '');
});

test('收尾带这一轮记录的路径只在给了时出现，别的时机不带', () => {
  const pi = piEvent({ type: 'agent_before_settle' }, { sessionId: 's', stopHookActive: false, lastAssistantMessage: 'x',
    transcriptPath: '/w/.mousecrew/hooks/window.json.turn.jsonl' }).events[0];
  assert.equal(pi.transcript_path, '/w/.mousecrew/hooks/window.json.turn.jsonl');
  assert.equal(Object.hasOwn(piEvent({ type: 'agent_before_settle' }, {}).events[0], 'transcript_path'), false);
  assert.equal(Object.hasOwn(piEvent({ type: 'input', text: 'hi' }, { transcriptPath: '/x' }).events[0], 'transcript_path'), false);
  const kiro = kiroEvent({ hook_event_name: 'stop', assistant_response: 'done' }, { transcriptPath: '/k' }).events[0];
  assert.equal(kiro.transcript_path, '/k');
  assert.equal(Object.hasOwn(kiroEvent({ hook_event_name: 'stop' }).events[0], 'transcript_path'), false);
  assert.equal(Object.hasOwn(kiroEvent({ hook_event_name: 'userPromptSubmit', prompt: 'p' }, { transcriptPath: '/k' }).events[0],
    'transcript_path'), false);
});
