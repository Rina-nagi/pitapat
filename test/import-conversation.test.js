const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const estimateMessageTokens = require('../kit/import/estimateMessageTokens');
const toolSentence = require('../kit/import/toolSentence');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');
const readPiConversation = require('../kit/import/readPiConversation');
const readCodexConversation = require('../kit/import/readCodexConversation');
const toClaudeCodeSession = require('../kit/import/toClaudeCodeSession');
const toPiSession = require('../kit/import/toPiSession');
const { SessionManager } = require(path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
));

const TIME = '2026-01-01T00:00:00.000Z';

function temporaryDirectory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-conversation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeSession(root, name, rows, { eol = '\n' } = {}) {
  const file = path.join(root, name);
  const lines = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row)));
  fs.writeFileSync(file, `${lines.join(eol)}${eol}`);
  return file;
}

function claudeRow(uuid, parentUuid, type, content, extra = {}) {
  return {
    type,
    uuid,
    parentUuid,
    sessionId: 'KNOWN-SESSION-ID',
    cwd: '/known',
    timestamp: TIME,
    ...extra,
    message: { role: type, content },
  };
}

function missing(texts, messages) {
  const haystack = JSON.stringify(messages);
  return texts.filter((text) => haystack.includes(text));
}

test('the tool sentence names the tool, its argument, and the head of what came back', () => {
  assert.equal(
    toolSentence({ name: 'Bash', input: { command: 'git status --short' }, output: 'M a.js\n?? b.js' }),
    '（用 Bash 跑了 `git status --short`，输出开头：M a.js ?? b.js）',
  );
  assert.equal(
    toolSentence({ name: 'Bash', input: { command: 'echo hi' }, output: 'hi', who: 'user' }),
    '（她用 Bash 跑了 `echo hi`，输出开头：hi）',
  );
  assert.equal(
    toolSentence({ name: 'Bash', input: { command: 'ls' }, output: 'nope', isError: true }),
    '（用 Bash 跑了 `ls`，出错：nope）',
  );
  assert.equal(toolSentence({ name: 'Read', input: { file_path: '/a.js' } }), '（用 Read 读了 /a.js，没有输出）');
  assert.equal(
    toolSentence({ name: 'apply_patch', input: { patch: '*** Begin Patch\n*** Update File: a.js\n*** Add File: b.js\n' } }),
    '（用 apply_patch 改了 a.js、b.js，没有输出）',
  );
  assert.equal(
    toolSentence({ name: 'Grep', input: { pattern: 'needle', path: 'src' }, output: 'src/a.js' }),
    '（用 Grep 搜了「needle」（在 src），输出开头：src/a.js）',
  );
  assert.equal(
    toolSentence({ name: 'mcp__demo__order_show', input: { id: 'T-1' }, output: '{}' }),
    '（调了 order_show，输出开头：{}）',
  );
  assert.equal(
    toolSentence({ name: 'mcp__demo__order_show', input: { id: 'T-1' } }),
    '（调了 order_show，没有输出）',
  );
  assert.equal(
    toolSentence({ name: 'mcp__demo__find', output: 'found it' }),
    '（调了 find，输出开头：found it）',
  );
  const search = toolSentence({ name: 'Grep', input: { pattern: 'p'.repeat(300), path: 'd'.repeat(300) }, output: 'ok' });
  const searched = search.slice('（用 Grep '.length, search.indexOf('，输出开头：'));
  assert.ok(Array.from(searched).length <= 200, `${searched} is longer than 200 characters`);
  assert.equal(searched.endsWith('…'), true);
  const patched = toolSentence({ name: 'apply_patch', input: { patch: `*** Begin Patch\n*** Update File: ${'f'.repeat(400)}\n` } });
  const changed = patched.slice('（用 apply_patch 改了 '.length, patched.indexOf('，没有输出）'));
  assert.ok(Array.from(changed).length <= 200, `${changed} is longer than 200 characters`);
  assert.equal(changed.endsWith('…'), true);
  const long = toolSentence({ name: 'Bash', input: { command: 'x'.repeat(500) }, output: 'y'.repeat(500) });
  assert.equal(Array.from(long).filter((character) => character === 'x').length, 199);
  assert.equal(Array.from(long).filter((character) => character === 'y').length, 199);
});

test('the Claude Code reader keeps one plain conversation from the last reply back past compaction', async (t) => {
  const root = temporaryDirectory(t);
  const file = writeSession(root, 'session.jsonl', [
    claudeRow('KNOWN-UUID-1', null, 'user', 'USER-ONE'),
    claudeRow('KNOWN-UUID-2', 'KNOWN-UUID-1', 'assistant', [
      { type: 'thinking', thinking: 'THINKING-BODY-claude', signature: 'SIGNATURE-claude' },
      { type: 'redacted_thinking', data: 'REDACTED-BODY-claude' },
      { type: 'text', text: 'ASSISTANT-ONE' },
    ]),
    claudeRow('KNOWN-UUID-3', 'KNOWN-UUID-2', 'user', 'USER-TWO\n<system-reminder>REMINDER-BODY-claude</system-reminder>\ntail'),
    claudeRow('KNOWN-UUID-4', 'KNOWN-UUID-3', 'assistant', [
      { type: 'tool_use', id: 'KNOWN-TOOL-1', name: 'Bash', input: { command: 'git status --short' } },
    ], { message: { id: 'KNOWN-MESSAGE-1', role: 'assistant', content: [] } }),
    claudeRow('KNOWN-UUID-BRANCH', 'KNOWN-UUID-3', 'assistant', 'BRANCH-TEXT-claude'),
    claudeRow('KNOWN-UUID-5', 'KNOWN-UUID-4', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'KNOWN-TOOL-1',
        content: 'TOOL-OUTPUT-claude <system-reminder>TOOL-REMINDER-claude</system-reminder>',
      },
    ]),
    claudeRow('KNOWN-UUID-6', 'KNOWN-UUID-BRANCH', 'user', 'BRANCH-USER-TEXT-claude'),
    claudeRow('KNOWN-UUID-7', 'KNOWN-UUID-5', 'user', [
      { type: 'tool_result', tool_use_id: 'KNOWN-TOOL-ORPHAN', content: 'ORPHAN-RESULT-claude' },
    ]),
    claudeRow('KNOWN-UUID-9', 'KNOWN-UUID-7', 'user', 'META-TEXT-claude', { isMeta: true }),
    claudeRow('KNOWN-UUID-10', 'KNOWN-UUID-9', 'user', '<command-name>/clear</command-name>\nWRAPPER-BODY-claude'),
    claudeRow('KNOWN-UUID-11', 'KNOWN-UUID-10', 'user', '<bash-input>echo hi</bash-input>'),
    claudeRow('KNOWN-UUID-SIDECHAIN', 'KNOWN-UUID-11', 'assistant', 'SIDECHAIN-ONCHAIN-claude', { isSidechain: true }),
    claudeRow('KNOWN-UUID-12', 'KNOWN-UUID-SIDECHAIN', 'user', '<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>'),
    claudeRow('KNOWN-UUID-PROSE', 'KNOWN-UUID-12', 'user', '示例：<bash-input>echo hi</bash-input>，没执行'),
    claudeRow('KNOWN-UUID-BASH-ERR-IN', 'KNOWN-UUID-PROSE', 'user', '<bash-input>false</bash-input>'),
    claudeRow('KNOWN-UUID-BASH-ERR', 'KNOWN-UUID-BASH-ERR-IN', 'user', '<bash-stdout>out</bash-stdout><bash-stderr>boom</bash-stderr>'),
    claudeRow('KNOWN-UUID-BASH-MIXED', 'KNOWN-UUID-BASH-ERR', 'user', '<bash-input>a</bash-input><bash-stdout>b</bash-stdout>'),
    claudeRow('KNOWN-UUID-BASH-LONELY', 'KNOWN-UUID-BASH-MIXED', 'user', '<bash-stdout>lonely</bash-stdout>'),
    claudeRow('KNOWN-UUID-BASH-DOUBLE', 'KNOWN-UUID-BASH-LONELY', 'user', '<bash-input>a</bash-input><bash-input>b</bash-input>'),
    claudeRow('KNOWN-UUID-BASH-NESTED-IN', 'KNOWN-UUID-BASH-DOUBLE', 'user', '<bash-input>echo nested</bash-input>'),
    claudeRow('KNOWN-UUID-BASH-NESTED-OUT', 'KNOWN-UUID-BASH-NESTED-IN', 'user', '<bash-stdout>trap <bash-input>x</bash-input></bash-stdout>'),
    claudeRow('KNOWN-UUID-13', 'KNOWN-UUID-BASH-NESTED-OUT', 'user', [
      { type: 'image', source: { type: 'base64', data: 'IMAGE-BODY-claude' } },
    ]),
    { type: 'api-request-blob', uuid: 'KNOWN-UUID-14', parentUuid: 'KNOWN-UUID-13', blob: 'BLOB-BODY-claude' },
    { type: 'attachment', uuid: 'KNOWN-UUID-15', parentUuid: 'KNOWN-UUID-14', attachment: { text: 'ATTACH-BODY-claude' } },
    claudeRow('KNOWN-UUID-16', 'KNOWN-UUID-15', 'user', 'USER-BEFORE-COMPACT'),
    { type: 'system', subtype: 'session-owner', uuid: 'KNOWN-UUID-17', parentUuid: 'KNOWN-UUID-16' },
    claudeRow('KNOWN-UUID-SUMMARY', null, 'user', 'COMPACT-SUMMARY-claude', {
      isCompactSummary: true, logicalParentUuid: 'KNOWN-UUID-17',
    }),
    claudeRow('KNOWN-UUID-18', 'KNOWN-UUID-SUMMARY', 'assistant', [
      { type: 'text', text: '  ASSISTANT-AFTER-COMPACT\n' },
    ]),
    claudeRow('KNOWN-UUID-19', 'KNOWN-UUID-18', 'user', 'USER-LAST'),
    'not json at all',
    { type: 'progress', note: 'NO-UUID-claude' },
    { type: 'progress', uuid: 'KNOWN-UUID-OFFCHAIN', parentUuid: 'KNOWN-UUID-19', note: 'OFFCHAIN-claude' },
    claudeRow('KNOWN-UUID-20', 'KNOWN-UUID-19', 'user', 'USER-LAST-REALLY'),
    claudeRow('KNOWN-UUID-21', 'KNOWN-UUID-20', 'assistant', 'SIDECHAIN-TEXT-claude', { isSidechain: true }),
  ]);

  const result = await readClaudeCodeConversation(file);
  assert.deepEqual(result.messages.map((message) => message.role), [
    'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user',
  ]);
  assert.equal(result.messages[0].text, 'USER-ONE');
  assert.equal(result.messages[1].text, 'ASSISTANT-ONE');
  assert.match(result.messages[2].text, /^USER-TWO\n\ntail$/);
  assert.equal(result.messages[3].text,
    '（用 Bash 跑了 `git status --short`，输出开头：TOOL-OUTPUT-claude）\n\n'
    + '（用 未知工具，输出开头：ORPHAN-RESULT-claude）');
  assert.equal(result.messages[4].text,
    '（她用 Bash 跑了 `echo hi`，输出开头：hi）\n\n'
    + '示例：<bash-input>echo hi</bash-input>，没执行\n\n'
    + '（她用 Bash 跑了 `false`，出错：out boom）\n\n'
    + '<bash-input>a</bash-input><bash-stdout>b</bash-stdout>\n\n'
    + '<bash-stdout>lonely</bash-stdout>\n\n'
    + '<bash-input>a</bash-input><bash-input>b</bash-input>\n\n'
    + '（她用 Bash 跑了 `echo nested`，输出开头：trap <bash-input>x</bash-input>）\n\n'
    + '（这里有一张图）\n\nUSER-BEFORE-COMPACT');
  assert.equal(result.messages[5].text, '  ASSISTANT-AFTER-COMPACT\n');
  assert.equal(result.messages[6].text, 'USER-LAST\n\nUSER-LAST-REALLY');
  for (const message of result.messages) {
    assert.equal(message.estimatedTokens, estimateMessageTokens(message.text));
    assert.equal(message.timestamp, TIME);
  }
  assert.deepEqual(missing([
    'THINKING-BODY-claude', 'SIGNATURE-claude', 'REDACTED-BODY-claude', 'REMINDER-BODY-claude',
    'BRANCH-TEXT-claude', 'BRANCH-USER-TEXT-claude', 'SIDECHAIN-TEXT-claude', 'SIDECHAIN-ONCHAIN-claude',
    'META-TEXT-claude', 'NO-UUID-claude', 'OFFCHAIN-claude', 'TOOL-REMINDER-claude',
    'WRAPPER-BODY-claude', 'IMAGE-BODY-claude', 'BLOB-BODY-claude', 'ATTACH-BODY-claude',
    'COMPACT-SUMMARY-claude', 'KNOWN-UUID', 'KNOWN-TOOL', 'KNOWN-MESSAGE', 'KNOWN-SESSION-ID',
  ], result.messages), []);
  assert.deepEqual(missing(['USER-ONE'], result.messages), ['USER-ONE']);
  assert.deepEqual(result.skipped, {
    meta: 1,
    'compact-summary': 1,
    sidechain: 1,
    'type:api-request-blob': 1,
    'type:attachment': 1,
    'type:system': 1,
    'type:progress': 2,
    'invalid-json': 1,
  });
});

test('the pi reader keeps one plain conversation on the active path and applies context edits', async (t) => {
  const root = temporaryDirectory(t);
  const rows = [
    { type: 'session', version: 3, id: 'KNOWN-PI-SESSION', timestamp: TIME, cwd: '/known' },
    { type: 'message', id: 'p1', parentId: null, timestamp: TIME, message: { role: 'user', content: 'USER-ONE' } },
    {
      type: 'message',
      id: 'p2',
      parentId: 'p1',
      timestamp: TIME,
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'THINKING-BODY-pi' }, { type: 'text', text: 'ASSISTANT-ONE' }],
      },
    },
    {
      type: 'message',
      id: 'p3',
      parentId: 'p2',
      timestamp: TIME,
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'KNOWN-PI-CALL-1', name: 'bash', arguments: { command: 'ls -la' } }] },
    },
    { type: 'message', id: 'p-branch', parentId: 'p2', timestamp: TIME, message: { role: 'assistant', content: [{ type: 'text', text: 'BRANCH-TEXT-pi' }] } },
    {
      type: 'message',
      id: 'p4',
      parentId: 'p3',
      timestamp: TIME,
      message: { role: 'toolResult', toolCallId: 'KNOWN-PI-CALL-1', content: [{ type: 'text', text: 'TOOL-OUTPUT-pi' }], isError: false },
    },
    { type: 'message', id: 'p5', parentId: 'p4', timestamp: TIME, message: { role: 'system', content: 'SYSTEM-BODY-pi' } },
    { type: 'custom_message', id: 'p6', parentId: 'p5', timestamp: TIME, customType: 'known', content: 'CUSTOM-MSG-pi' },
    { type: 'message', id: 'p7', parentId: 'p6', timestamp: TIME, message: { role: 'user', content: 'EDITED-ME-pi' } },
    { type: 'context_edit', id: 'p8', parentId: 'p7', timestamp: TIME, targetId: 'p7', replacement: { content: 'REPLACED-pi' } },
    { type: 'message', id: 'p9', parentId: 'p8', timestamp: TIME, message: { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT-TWO' }] } },
    { type: 'message', id: 'p10', parentId: 'p9', timestamp: TIME, message: { role: 'user', content: 'OMIT-ME-pi' } },
    { type: 'context_edit', id: 'p11', parentId: 'p10', timestamp: TIME, targetId: 'p10', replacement: null },
    {
      type: 'message',
      id: 'p12',
      parentId: 'p11',
      timestamp: TIME,
      message: { role: 'bashExecution', command: 'echo pi', output: 'pi', exitCode: 0, cancelled: false, truncated: false },
    },
    {
      type: 'message',
      id: 'p13',
      parentId: 'p12',
      timestamp: TIME,
      message: { role: 'bashExecution', command: 'echo secret', output: 'SECRET-BASH-pi', exitCode: 0, excludeFromContext: true },
    },
    {
      type: 'message',
      id: 'p14',
      parentId: 'p13',
      timestamp: TIME,
      message: { role: 'user', content: [{ type: 'image', data: 'IMAGE-BODY-pi', mimeType: 'image/png' }] },
    },
    { type: 'compaction', id: 'p15', parentId: 'p14', timestamp: TIME, summary: 'COMPACT-BODY-pi', firstKeptEntryId: 'p14', tokensBefore: 100 },
    { type: 'branch_summary', id: 'p16', parentId: 'p15', timestamp: TIME, fromId: 'p10', summary: 'BRANCH-SUMMARY-pi' },
    {
      type: 'message',
      id: 'p17',
      parentId: 'p16',
      timestamp: TIME,
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'KNOWN-PI-CALL-2', name: 'read', arguments: { path: '/x' } }] },
    },
    { type: 'message', id: 'p18', parentId: 'p17', timestamp: TIME, message: { role: 'toolResult', toolCallId: 'KNOWN-PI-MISSING', content: 'ORPHAN-RESULT-pi' } },
    { type: 'model_change', id: 'p19', parentId: 'p18', timestamp: TIME, provider: 'known', modelId: 'known' },
    { type: 'message', id: 'p20', parentId: 'p19', timestamp: TIME, message: { role: 'user', content: 'USER-LAST-pi' } },
    { type: 'label', id: 'p21', parentId: 'p20', timestamp: TIME, targetId: 'p1', label: 'known' },
    'not json at all',
    { type: 'mystery_row', id: 'p22', parentId: 'p21', timestamp: TIME, stuff: 'UNKNOWN-ROW-pi' },
    { type: 'message', id: 'p23', parentId: 'p22', timestamp: TIME, message: { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT-LAST' }] } },
    { type: 'context_edit', id: 'p24', parentId: 'p23', timestamp: TIME, targetId: 'p9', replacement: { content: 'REPLACED-ASSISTANT-pi' } },
  ];
  const file = writeSession(root, 'session.jsonl', rows);

  const result = await readPiConversation(file);
  assert.deepEqual(result.messages.map((message) => message.role), [
    'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant',
  ]);
  assert.equal(result.messages[0].text, 'USER-ONE');
  assert.equal(result.messages[1].text,
    `ASSISTANT-ONE\n\n（用 bash 跑了 \`ls -la\`，输出开头：TOOL-OUTPUT-pi）`);
  assert.equal(result.messages[2].text, 'REPLACED-pi');
  assert.equal(result.messages[3].text, 'REPLACED-ASSISTANT-pi');
  assert.equal(result.messages[4].text,
    '（她用 bash 跑了 `echo pi`，输出开头：pi）\n\n（这里有一张图）');
  assert.equal(result.messages[5].text,
    '（用 read 读了 /x，没有输出）\n\n（用 未知工具，输出开头：ORPHAN-RESULT-pi）');
  assert.equal(result.messages[6].text, 'USER-LAST-pi');
  assert.equal(result.messages[7].text, 'ASSISTANT-LAST');
  assert.deepEqual(missing([
    'THINKING-BODY-pi', 'BRANCH-TEXT-pi', 'SYSTEM-BODY-pi', 'CUSTOM-MSG-pi', 'EDITED-ME-pi',
    'OMIT-ME-pi', 'SECRET-BASH-pi', 'IMAGE-BODY-pi', 'COMPACT-BODY-pi', 'BRANCH-SUMMARY-pi',
    'UNKNOWN-ROW-pi', 'KNOWN-PI', 'ASSISTANT-TWO',
  ], result.messages), []);
  assert.deepEqual(missing(['USER-ONE'], result.messages), ['USER-ONE']);
  assert.deepEqual(result.skipped, {
    system: 1,
    custom_message: 1,
    'context-edit': 1,
    'excluded-bash': 1,
    compaction: 1,
    branch_summary: 1,
    model_change: 1,
    label: 1,
    'invalid-json': 1,
    'type:mystery_row': 1,
  });
});

test('the Codex reader keeps one plain conversation and drops everything generated around it', async (t) => {
  const root = temporaryDirectory(t);
  const item = (payload) => ({ timestamp: TIME, type: 'response_item', payload });
  const user = (text) => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const file = writeSession(root, 'rollout.jsonl', [
    { timestamp: TIME, type: 'session_meta', payload: { id: 'KNOWN-CODEX-SESSION', cwd: '/known' } },
    user('# AGENTS.md instructions for /known\nAGENTS-BODY-codex'),
    user('<environment_context>ENV-BODY-codex</environment_context>'),
    user('Another language model started to solve this problem\nHANDOFF-BODY-codex'),
    user('<recommended_plugins>PLUGINS-BODY-codex</recommended_plugins>'),
    item({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '<environment_context>MIXED-ENV-codex</environment_context>' },
        { type: 'input_text', text: 'USER-MIXED-codex' },
      ],
    }),
    item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'DEVELOPER-BODY-codex' }] }),
    item({ type: 'reasoning', encrypted_content: 'ENCRYPTED-BODY-codex', summary: [{ type: 'summary_text', text: 'REASONING-BODY-codex' }] }),
    user('USER-ONE'),
    item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ASSISTANT-ONE' }] }),
    item({ type: 'custom_tool_call', name: 'exec', call_id: 'KNOWN-CODEX-CALL-1', input: 'const r = await tools.exec("ls")' }),
    item({ type: 'custom_tool_call_output', call_id: 'KNOWN-CODEX-CALL-1', output: 'TOOL-OUTPUT-codex' }),
    item({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git status"}', call_id: 'KNOWN-CODEX-CALL-2' }),
    item({ type: 'function_call_output', call_id: 'KNOWN-CODEX-CALL-2', output: 'M file' }),
    item({ type: 'function_call', name: 'shell', arguments: '{not json', call_id: 'KNOWN-CODEX-CALL-3' }),
    item({ type: 'function_call_output', call_id: 'KNOWN-CODEX-CALL-3', output: 'BROKEN-ARGS-OUT-codex' }),
    item({ type: 'custom_tool_call_output', call_id: 'KNOWN-CODEX-MISSING', output: 'ORPHAN-RESULT-codex' }),
    item({ type: 'custom_tool_call', name: 'exec', call_id: 'KNOWN-CODEX-CALL-4', input: 'echo no output' }),
    { timestamp: TIME, type: 'event_msg', payload: { type: 'agent_message', message: 'EVENT-BODY-codex' } },
    { timestamp: TIME, type: 'turn_context', payload: { cwd: '/known' } },
    { timestamp: TIME, type: 'compacted', payload: { message: 'COMPACTED-BODY-codex' } },
    { timestamp: TIME, type: 'token_count', payload: { total: 1 } },
    'not json at all',
    user('USER-LAST'),
    item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ASSISTANT-LAST' }] }),
    { timestamp: TIME, type: 'mystery_type', payload: {} },
  ]);

  const result = await readCodexConversation(file);
  assert.deepEqual(result.messages.map((message) => message.role), [
    'user', 'assistant', 'user', 'assistant',
  ]);
  assert.equal(result.messages[0].text, 'USER-MIXED-codex\n\nUSER-ONE');
  assert.equal(result.messages[1].text, [
    'ASSISTANT-ONE',
    '（用 exec 跑了 `const r = await tools.exec("ls")`，输出开头：TOOL-OUTPUT-codex）',
    '（用 exec_command 跑了 `git status`，输出开头：M file）',
    '（用 shell 跑了 `{not json`，输出开头：BROKEN-ARGS-OUT-codex）',
    '（用 未知工具，输出开头：ORPHAN-RESULT-codex）',
    '（用 exec 跑了 `echo no output`，没有输出）',
  ].join('\n\n'));
  assert.equal(result.messages[2].text, 'USER-LAST');
  assert.equal(result.messages[3].text, 'ASSISTANT-LAST');
  assert.deepEqual(missing([
    'AGENTS-BODY-codex', 'ENV-BODY-codex', 'HANDOFF-BODY-codex', 'PLUGINS-BODY-codex',
    'MIXED-ENV-codex',
    'DEVELOPER-BODY-codex', 'ENCRYPTED-BODY-codex', 'REASONING-BODY-codex', 'EVENT-BODY-codex',
    'COMPACTED-BODY-codex', 'KNOWN-CODEX',
  ], result.messages), []);
  assert.deepEqual(missing(['USER-MIXED-codex'], result.messages), ['USER-MIXED-codex']);
  assert.deepEqual(missing(['USER-ONE'], result.messages), ['USER-ONE']);
  assert.deepEqual(result.skipped, {
    injected: 5,
    developer: 1,
    reasoning: 1,
    event_msg: 1,
    turn_context: 1,
    compacted: 1,
    token_count: 1,
    session_meta: 1,
    'invalid-json': 1,
    'type:mystery_type': 1,
  });
});

test('CRLF sessions and Windows paths read the same as LF ones', async (t) => {
  const root = temporaryDirectory(t);
  const windows = 'C:\\work\\project';
  const file = writeSession(root, 'rollout.jsonl', [
    { timestamp: TIME, type: 'session_meta', payload: { cwd: windows } },
    {
      timestamp: TIME,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'USER-WINDOWS' }] },
    },
    {
      timestamp: TIME,
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `dir ${windows}` }), call_id: 'w1' },
    },
    { timestamp: TIME, type: 'response_item', payload: { type: 'function_call_output', call_id: 'w1', output: 'a.txt' } },
  ], { eol: '\r\n' });
  const result = await readCodexConversation(file);
  assert.deepEqual(result.messages.map((message) => message.text), [
    'USER-WINDOWS',
    `（用 exec_command 跑了 \`dir ${windows}\`，输出开头：a.txt）`,
  ]);
  assert.deepEqual(result.skipped, { session_meta: 1 });

  const claudeFile = writeSession(root, 'claude.jsonl', [
    claudeRow('c1', null, 'user', 'USER-CRLF'),
    claudeRow('c2', 'c1', 'assistant', 'ASSISTANT-CRLF'),
  ], { eol: '\r\n' });
  const claude = await readClaudeCodeConversation(claudeFile);
  assert.deepEqual(claude.messages.map((message) => message.text), ['USER-CRLF', 'ASSISTANT-CRLF']);
  assert.deepEqual(claude.skipped, {});

  const piFile = writeSession(root, 'pi.jsonl', [
    { type: 'session', version: 3, id: 'crlf', timestamp: TIME, cwd: windows },
    { type: 'message', id: 'x1', parentId: null, timestamp: TIME, message: { role: 'user', content: 'USER-PI-CRLF' } },
  ], { eol: '\r\n' });
  const pi = await readPiConversation(piFile);
  assert.deepEqual(pi.messages.map((message) => message.text), ['USER-PI-CRLF']);
  assert.deepEqual(pi.skipped, {});
});

test('a fifty megabyte Codex session is read without holding the file in memory', (t) => {
  const root = temporaryDirectory(t);
  const pad = 'q'.repeat(200);
  const rows = [];
  for (let index = 0; index < 200000; index += 1) {
    rows.push({
      timestamp: TIME,
      type: 'token_count',
      payload: { index, pad },
    });
  }
  rows.push({
    timestamp: TIME,
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'USER-BIG' }] },
  });
  const file = writeSession(root, 'rollout-big.jsonl', rows);
  const size = fs.statSync(file).size;
  assert.ok(size > 50 * 1024 * 1024, `session file is only ${size} bytes`);

  const reader = path.join(__dirname, '..', 'kit', 'import', 'readCodexConversation');
  const capped = (body) => execFileSync(process.execPath, [
    '--max-old-space-size=80', '-e', body,
  ], { encoding: 'utf8', stdio: 'pipe' });
  const streamed = capped(`
    const readCodexConversation = require(${JSON.stringify(reader)});
    readCodexConversation(${JSON.stringify(file)}).then((result) => {
      process.stdout.write(JSON.stringify({ messages: result.messages, skipped: result.skipped }));
    });
  `);
  assert.deepEqual(JSON.parse(streamed), {
    messages: [{ role: 'user', text: 'USER-BIG', timestamp: TIME, estimatedTokens: 3 }],
    skipped: { token_count: 200000 },
  });

  assert.throws(
    () => capped(`
      const fs = require('node:fs');
      const rows = fs.readFileSync(${JSON.stringify(file)}, 'utf8').split('\n').filter(Boolean);
      process.stdout.write(String(rows.length));
    `),
    (error) => error.status !== 0,
    'the same heap cap must reject a reader that reads the whole session at once',
  );
});

test('a Claude session full of thinking on branches is read without keeping that thinking', (t) => {
  const root = temporaryDirectory(t);
  const rows = [];
  for (let index = 0; index < 60000; index += 1) {
    rows.push(claudeRow(`BRANCH-${index}`, 'KNOWN-BIG-1', 'assistant', [
      { type: 'thinking', thinking: 't'.repeat(2000), signature: 's'.repeat(40) },
      { type: 'text', text: 'x' },
    ]));
  }
  rows.push(claudeRow('KNOWN-BIG-1', null, 'user', 'USER-BIG'));
  const file = writeSession(root, 'claude-big.jsonl', rows);
  assert.ok(fs.statSync(file).size > 100 * 1024 * 1024, 'session file is too small to prove anything');

  const reader = path.join(__dirname, '..', 'kit', 'import', 'readClaudeCodeConversation');
  const capped = (body) => execFileSync(process.execPath, [
    '--max-old-space-size=100', '-e', body,
  ], { encoding: 'utf8', stdio: 'pipe' });
  const streamed = capped(`
    const readClaudeCodeConversation = require(${JSON.stringify(reader)});
    readClaudeCodeConversation(${JSON.stringify(file)}).then((result) => {
      process.stdout.write(JSON.stringify({ messages: result.messages, skipped: result.skipped }));
    });
  `);
  assert.deepEqual(JSON.parse(streamed), {
    messages: [{ role: 'user', text: 'USER-BIG', timestamp: TIME, estimatedTokens: 3 }],
    skipped: {},
  });

  assert.throws(
    () => capped(`
      const fs = require('node:fs');
      const rows = fs.readFileSync(${JSON.stringify(file)}, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      process.stdout.write(String(rows.length));
    `),
    (error) => error.status !== 0,
    'the same heap cap must reject a reader that holds the whole session in memory',
  );
});

test('rows without a usable timestamp still give every message a valid ISO time', async (t) => {
  const root = temporaryDirectory(t);
  const before = new Date().toISOString();

  const claudeFile = writeSession(root, 'claude-no-time.jsonl', [
    { type: 'user', uuid: 'n1', parentUuid: null, message: { role: 'user', content: 'USER-NO-TIME' } },
    { type: 'assistant', uuid: 'n2', parentUuid: 'n1', timestamp: 'not-a-date', message: { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT-BAD-TIME' }] } },
    { type: 'user', uuid: 'n3', parentUuid: 'n2', timestamp: null, message: { role: 'user', content: 'USER-NULL-TIME' } },
  ]);
  const piFile = writeSession(root, 'pi-no-time.jsonl', [
    { type: 'session', version: 3, id: 'no-time', cwd: '/known' },
    { type: 'message', id: 'q1', parentId: null, message: { role: 'user', content: 'USER-NO-TIME' } },
    { type: 'message', id: 'q2', parentId: 'q1', timestamp: 'not-a-date', message: { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT-BAD-TIME' }] } },
  ]);
  const codexFile = writeSession(root, 'rollout-no-time.jsonl', [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'USER-NO-TIME' }] } },
    { type: 'response_item', timestamp: 'not-a-date', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ASSISTANT-BAD-TIME' }] } },
  ]);

  const reads = [
    await readClaudeCodeConversation(claudeFile),
    await readPiConversation(piFile),
    await readCodexConversation(codexFile),
  ];
  const after = new Date().toISOString();
  for (const result of reads) {
    assert.ok(result.messages.length >= 2);
    for (const message of result.messages) {
      assert.equal(typeof message.timestamp, 'string');
      assert.equal(Number.isNaN(Date.parse(message.timestamp)), false, `${message.timestamp} does not parse`);
      assert.equal(message.timestamp, new Date(message.timestamp).toISOString());
      assert.ok(message.timestamp >= before && message.timestamp <= after, `${message.timestamp} is not the read time`);
    }
  }
});

function plain(role, text) {
  return { role, text, timestamp: TIME, estimatedTokens: estimateMessageTokens(text) };
}

function washedMessages() {
  return [
    plain('user', 'OLD-USER-ONE'), plain('assistant', 'OLD-ASSISTANT-ONE'),
    plain('user', 'KEPT-USER'), plain('assistant', 'KEPT-ASSISTANT'),
  ];
}

function sessionRows(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('a washed session keeps its summary first, because nothing before it is left to read', async (t) => {
  const root = temporaryDirectory(t);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const claude = toClaudeCodeSession(washedMessages(), {
    cwd, claudeHome: path.join(root, 'claude-home'), summary: 'WASH-SUMMARY-claude', keepFromIndex: 2,
  });
  const pi = toPiSession(washedMessages(), {
    sessionDir: path.join(root, 'pi'), cwd, provider: 'kimi-coding', model: 'k3',
    summary: 'WASH-SUMMARY-pi', keepFromIndex: 2,
  });
  for (const [result, summary, dropped] of [
    [await readClaudeCodeConversation(claude.path), 'WASH-SUMMARY-claude', 'compact-summary'],
    [await readPiConversation(pi.path), 'WASH-SUMMARY-pi', 'compaction'],
  ]) {
    assert.deepEqual(result.messages.map((message) => [message.role, message.text]), [
      ['user', `${summary}\n\nKEPT-USER`], ['assistant', 'KEPT-ASSISTANT'],
    ]);
    assert.equal(result.skipped[dropped], undefined);
  }
});

test('a pi summary with no kept message comes first; one whose kept id is gone is judged where it sits', async (t) => {
  const root = temporaryDirectory(t);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const alone = toPiSession(washedMessages(), {
    sessionDir: path.join(root, 'alone'), cwd, provider: 'kimi-coding', model: 'k3',
    summary: 'ONLY-SUMMARY-pi', keepFromIndex: 4,
  });
  const onlySummary = await readPiConversation(alone.path);
  assert.deepEqual(onlySummary.messages.map((message) => [message.role, message.text]), [['user', 'ONLY-SUMMARY-pi']]);
  assert.equal(onlySummary.skipped.compaction, undefined);

  const gone = toPiSession(washedMessages(), {
    sessionDir: path.join(root, 'gone'), cwd, provider: 'kimi-coding', model: 'k3',
    summary: 'GONE-SUMMARY-pi', keepFromIndex: 2,
  });
  const rows = sessionRows(gone.path).map((row) => (row.type === 'compaction' ? { ...row, firstKeptEntryId: 'NOT-THERE' } : row));
  fs.writeFileSync(gone.path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const goneKept = await readPiConversation(gone.path);
  assert.deepEqual(goneKept.messages.map((message) => [message.role, message.text]), [
    ['user', 'KEPT-USER'], ['assistant', 'KEPT-ASSISTANT'],
  ]);
  assert.equal(goneKept.skipped.compaction, 1);
});

test("Claude Code's own full compaction that cannot be followed back keeps its summary first", async () => {
  const file = path.join(__dirname, 'fixtures', 'session-tail', 'recorded', 'claude-s4a-full-compaction-logical-null.jsonl');
  const summary = sessionRows(file).find((row) => row.isCompactSummary === true).message.content;
  const result = await readClaudeCodeConversation(file);
  assert.deepEqual([result.messages[0].role, result.messages[0].text], ['user', summary]);
  assert.equal(result.skipped['compact-summary'], undefined);
});

test("pi's own compaction with the originals still on the path is dropped as before", async (t) => {
  const root = temporaryDirectory(t);
  const session = SessionManager.create('/known', root);
  const texts = ['NATIVE-USER-ONE', 'NATIVE-ASSISTANT-ONE', 'NATIVE-USER-TWO', 'NATIVE-ASSISTANT-TWO'];
  const ids = texts.map((text, index) => session.appendMessage({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text }],
  }));
  session.appendCompaction('NATIVE-SUMMARY-pi', ids[2], 100);
  session.appendMessage({ role: 'user', content: [{ type: 'text', text: 'NATIVE-USER-AFTER' }] });
  const result = await readPiConversation(session.getSessionFile());
  assert.deepEqual(result.messages.map((message) => message.text), [...texts, 'NATIVE-USER-AFTER']);
  assert.equal(result.skipped.compaction, 1);
});

test("pi's own repeated compaction over the same earliest message keeps only the latest summary, as pi does", async (t) => {
  const root = temporaryDirectory(t);
  const session = SessionManager.create('/known', root);
  const say = (role, text) => session.appendMessage({ role, content: [{ type: 'text', text }] });
  const first = say('user', 'REPEAT-USER-ONE');
  say('assistant', 'REPEAT-ASSISTANT-ONE');
  session.appendCompaction('REPEAT-FIRST-SUMMARY', first, 100);
  say('user', 'REPEAT-USER-TWO');
  say('assistant', 'REPEAT-ASSISTANT-TWO');
  session.appendCompaction('REPEAT-SECOND-SUMMARY', first, 200);
  const file = session.getSessionFile();
  assert.equal(SessionManager.open(file, path.join(root, 'reopened')).buildSessionContext().messages[0].summary,
    'REPEAT-SECOND-SUMMARY');
  const result = await readPiConversation(file);
  assert.deepEqual(result.messages.map((message) => message.text), [
    'REPEAT-SECOND-SUMMARY\n\nREPEAT-USER-ONE', 'REPEAT-ASSISTANT-ONE', 'REPEAT-USER-TWO', 'REPEAT-ASSISTANT-TWO',
  ]);
  assert.equal(result.skipped.compaction, 1);
});

for (const runner of ['pi', 'claude']) test(`${runner} can separate the opening summary without changing legacy import`, async t => {
  const root = temporaryDirectory(t), messages = washedMessages();
  const session = runner === 'pi' ? toPiSession(messages, {
    sessionDir: root, cwd: root, provider: 'fixture', model: 'fixture', summary: 'OPENING-SUMMARY', keepFromIndex: 2,
  }) : toClaudeCodeSession(messages, { cwd: root, claudeHome: root, summary: 'OPENING-SUMMARY', keepFromIndex: 2 });
  const read = runner === 'pi' ? readPiConversation : readClaudeCodeConversation;
  const legacy = await read(session.path), explicit = await read(session.path, { separateSummary: false });
  assert.deepEqual(explicit, legacy);
  assert.equal(Object.hasOwn(legacy, 'summary'), false);
  assert.equal(legacy.messages[0].text, 'OPENING-SUMMARY\n\nKEPT-USER');
  const separated = await read(session.path, { separateSummary: true });
  assert.equal(separated.summary, 'OPENING-SUMMARY');
  assert.deepEqual(separated.messages, messages.slice(2));
  assert.deepEqual(separated.skipped, legacy.skipped);
});

for (const runner of ['pi', 'claude']) test(`${runner} reports a missing opening summary as null and fills unknown message times like legacy import`, async t => {
  const root = temporaryDirectory(t);
  const messages = [{ ...plain('user', 'UNKNOWN-TIME'), timestamp: 'not-a-date' }, plain('assistant', 'KNOWN-TIME')];
  const session = runner === 'pi' ? toPiSession(messages, {
    sessionDir: root, cwd: root, provider: 'fixture', model: 'fixture',
  }) : toClaudeCodeSession(messages, { cwd: root, claudeHome: root });
  const read = runner === 'pi' ? readPiConversation : readClaudeCodeConversation;
  const separated = await read(session.path, { separateSummary: true });
  assert.equal(separated.summary, null);
  assert.ok(Number.isFinite(Date.parse(separated.messages[0].timestamp)));
  assert.equal(separated.messages[1].timestamp, TIME);
  const legacy = await read(session.path);
  assert.equal(Object.hasOwn(legacy, 'summary'), false);
  assert.ok(Number.isFinite(Date.parse(legacy.messages[0].timestamp)));
  assert.deepEqual(separated.messages.map(row => row.text), ['UNKNOWN-TIME', 'KNOWN-TIME']);
});
