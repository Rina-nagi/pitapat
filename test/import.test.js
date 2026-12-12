const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readWebExport = require('../kit/import/readWebExport');
const readWebExportConversation = require('../kit/import/readWebExportConversation');
const flattenClaudeWebConversation = require('../kit/import/flattenClaudeWebConversation');
const toPiSession = require('../kit/import/toPiSession');
const toClaudeCodeSession = require('../kit/import/toClaudeCodeSession');
const planImport = require('../kit/import/planImport');
const buildCompressPrompt = require('../kit/import/buildCompressPrompt');
const chunkCompressionMessages = require('../kit/import/chunkCompressionMessages');

const fixturePath = path.join(__dirname, 'fixtures', 'claude-web-export.json');
const piPackage = require(path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
));

function fixture() {
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
}

function rows(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function conversationWithTexts(texts) {
  return {
    created_at: '2026-01-01T00:00:00.000Z',
    chat_messages: texts.map((text, index) => ({
      sender: index % 2 === 0 ? 'human' : 'assistant',
      created_at: `2026-01-01T00:00:0${index + 1}.000Z`,
      content: [{ type: 'text', text }],
    })),
  };
}

function messagesWithTexts(texts) {
  return flattenClaudeWebConversation(conversationWithTexts(texts));
}

const MODIFIED_AT = '2026-12-01T00:00:00.000Z';

function readExport(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const described = { title: path.parse(file).name, modifiedAt: MODIFIED_AT };
    const rows = readWebExport(handle, described);
    return rows && rows.map((row) => ({ ...row, messages: readWebExportConversation(handle, row, described) }));
  } finally {
    fs.closeSync(handle);
  }
}

test('the reader keeps every Claude conversation in file order and counts what will be imported', () => {
  const rowsRead = readExport(fixturePath);
  assert.deepEqual(rowsRead.map((row) => row.id), [
    'conversation-old', 'conversation-empty', 'conversation-middle', 'conversation-blocks',
  ]);
  const exported = fixture();
  for (const row of rowsRead) {
    const flattened = flattenClaudeWebConversation(exported.find((item) => item.uuid === row.id));
    assert.equal(row.messageCount, flattened.length, row.id);
    assert.deepEqual(row.messages, flattened, row.id);
  }
  assert.equal(rowsRead[1].messageCount, 0);
  assert.ok(rowsRead.every((row) => Number.isFinite(row.estimatedTokens)));
});

test('both writers preserve export text as alternating plain messages', (t) => {
  const root = temporaryRoot(t);
  const conversation = fixture().find((item) => item.uuid === 'conversation-blocks');
  const assistant = conversation.chat_messages.find((item) => item.uuid === 'blocks-assistant-one');
  assistant.content.find((block) => block.type === 'tool_use').input = { query: 'q'.repeat(350) };
  assistant.content.find((block) => block.type === 'tool_result').content = 'r'.repeat(2100);

  const cwd = path.join(root, 'project \u4e2d\u6587 space');
  fs.mkdirSync(cwd);
  const messages = flattenClaudeWebConversation(conversation);
  const pi = toPiSession(messages, {
    sessionDir: path.join(root, 'pi'), cwd, provider: 'kimi-coding', model: 'k3',
  });
  const claude = toClaudeCodeSession(messages, {
    cwd, claudeHome: path.join(root, 'claude-home'),
  });

  const piRows = rows(pi.path);
  assert.equal(piRows[0].version, 3);
  assert.equal(piRows[0].id, pi.sessionId);
  assert.equal(piRows[0].cwd, cwd);
  assert.equal(piRows[0].timestamp, messages[0].timestamp);
  const piMessages = piRows.slice(1);
  assert.deepEqual(piMessages.map((entry) => entry.message.role), ['user', 'assistant', 'user']);
  for (let index = 0; index < piMessages.length; index += 1) {
    assert.equal(piMessages[index].parentId, index === 0 ? null : piMessages[index - 1].id);
  }

  const userText = piMessages[0].message.content;
  assert.match(userText, /USER_CONTENT[\s\S]*SECOND_USER/);
  assert.match(userText, /\[attachment: notes\.txt\]\nATTACHMENT_TEXT/);
  assert.match(userText, /\[file not included in export: missing\.bin\]/);
  assert.doesNotMatch(userText, /WRONG MESSAGE TEXT|PRIVATE_THINKING|DROP_FLAG/);

  const assistantText = piMessages[1].message.content[0].text;
  assert.match(assistantText, /ASSISTANT_CONTENT[\s\S]*SECOND_ASSISTANT/);
  assert.doesNotMatch(assistantText, /ASSISTANT_THINKING/);
  const toolLine = assistantText.split('\n\n').find((line) => line.startsWith('（调了 lookup '));
  const argumentsShown = toolLine.slice('（调了 lookup '.length, toolLine.indexOf('，输出开头：'));
  assert.ok(argumentsShown.startsWith('{"query":"q'));
  assert.equal(Array.from(argumentsShown).length, 200);
  const outputShown = toolLine.slice(toolLine.indexOf('，输出开头：') + '，输出开头：'.length, -1);
  assert.ok(outputShown.startsWith('r'));
  assert.equal(Array.from(outputShown).length, 200);
  assert.equal(piMessages[1].message.api, 'anthropic-messages');
  assert.equal(piMessages[1].message.provider, 'kimi-coding');
  assert.equal(piMessages[1].message.model, 'k3');
  assert.equal(piMessages[1].message.usage.totalTokens, 0);

  const claudeRows = rows(claude.path);
  assert.deepEqual(claudeRows.map((entry) => entry.type), ['user', 'assistant', 'user']);
  assert.ok(path.dirname(claude.path).endsWith('project----space'));
  for (let index = 0; index < claudeRows.length; index += 1) {
    assert.equal(claudeRows[index].parentUuid, index === 0 ? null : claudeRows[index - 1].uuid);
    assert.equal(claudeRows[index].sessionId, claude.sessionId);
    assert.equal(claudeRows[index].cwd, cwd);
  }
  assert.deepEqual(Object.keys(claudeRows[0]).sort(), [
    'cwd', 'entrypoint', 'isSidechain', 'message', 'parentUuid', 'sessionId',
    'timestamp', 'type', 'userType', 'uuid', 'version',
  ]);
  assert.equal(claudeRows[1].message.model, 'imported');
  assert.equal(claudeRows[1].message.stop_reason, 'end_turn');
  assert.deepEqual(claudeRows[1].message.usage, {
    input_tokens: 0, output_tokens: 0,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
  });
  assert.equal(claudeRows[1].message.content[0].text, assistantText);
});

test('neither writer overwrites an existing session file', (t) => {
  const root = temporaryRoot(t);
  const empty = [];
  const fixed = '11111111-1111-4111-8111-111111111111';
  t.mock.method(crypto, 'randomUUID', () => fixed);

  const piOptions = {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
  };
  toPiSession(empty, piOptions);
  assert.throws(() => toPiSession(empty, piOptions), { code: 'EEXIST' });

  const claudeOptions = { cwd: root, claudeHome: path.join(root, 'claude-home') };
  toClaudeCodeSession(empty, claudeOptions);
  assert.throws(() => toClaudeCodeSession(empty, claudeOptions), { code: 'EEXIST' });
});

test('Claude Code output without compaction keeps the original bytes', (t) => {
  const root = temporaryRoot(t);
  const ids = ['session-id', 'user-row', 'assistant-row', 'assistant-message'];
  t.mock.method(crypto, 'randomUUID', () => ids.shift());
  const result = toClaudeCodeSession(messagesWithTexts(['hello', 'world']), {
    cwd: root,
    claudeHome: path.join(root, 'claude-home'),
  });
  const expected = [
    {
      parentUuid: null, isSidechain: false, type: 'user', uuid: 'user-row',
      timestamp: '2026-01-01T00:00:01.000Z', userType: 'external', entrypoint: 'cli',
      cwd: root, sessionId: 'session-id', version: '2.1.280',
      message: { role: 'user', content: 'hello' },
    },
    {
      parentUuid: 'user-row', isSidechain: false, type: 'assistant', uuid: 'assistant-row',
      timestamp: '2026-01-01T00:00:02.000Z', userType: 'external', entrypoint: 'cli',
      cwd: root, sessionId: 'session-id', version: '2.1.280',
      message: {
        id: 'msg_assistantmessage', type: 'message', role: 'assistant', model: 'imported',
        content: [{ type: 'text', text: 'world' }], stop_reason: 'end_turn',
        usage: {
          input_tokens: 0, output_tokens: 0,
          cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        },
      },
    },
  ];
  assert.equal(fs.readFileSync(result.path, 'utf8'), `${expected.map(JSON.stringify).join('\n')}\n`);
});

test('Pi message ids remain unique when a short random id collides', (t) => {
  const root = temporaryRoot(t);
  const values = [
    Buffer.from('12345678', 'hex'),
    Buffer.from('12345678', 'hex'),
    Buffer.from('87654321', 'hex'),
  ];
  t.mock.method(crypto, 'randomBytes', () => values.shift());

  const conversation = {
    created_at: '2026-01-01T00:00:00.000Z',
    chat_messages: [
      {
        sender: 'human', created_at: '2026-01-01T00:00:01.000Z',
        content: [{ type: 'text', text: 'first' }],
      },
      {
        sender: 'assistant', created_at: '2026-01-01T00:00:02.000Z',
        content: [{ type: 'text', text: 'second' }],
      },
    ],
  };
  const result = toPiSession(flattenClaudeWebConversation(conversation), {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
  });
  const messages = rows(result.path).slice(1);

  assert.deepEqual(messages.map((entry) => entry.id), ['12345678', '87654321']);
  assert.deepEqual(messages.map((entry) => entry.parentId), [null, '12345678']);
  assert.notEqual(messages[1].id, messages[1].parentId);
});

test('the reader estimates English and Chinese text from flattened UTF-8 bytes', (t) => {
  const root = temporaryRoot(t);
  const exportPath = path.join(root, 'conversations.json');
  fs.writeFileSync(exportPath, JSON.stringify([
    {
      uuid: 'english', name: 'English', updated_at: '2026-01-02T00:00:00.000Z',
      ...conversationWithTexts(['abcd']),
    },
    {
      uuid: 'chinese', name: 'Chinese', updated_at: '2026-01-01T00:00:00.000Z',
      ...conversationWithTexts(['你好']),
    },
  ]));

  assert.deepEqual(readExport(exportPath).map(({ id, estimatedTokens }) => ({ id, estimatedTokens })), [
    { id: 'english', estimatedTokens: 2 },
    { id: 'chinese', estimatedTokens: 2 },
  ]);
});

test('the reader records each conversation byte range so one conversation parses alone', (t) => {
  const root = temporaryRoot(t);
  const tricky = 'braces {}[] quote " backslash \\ 中文 🍄 \u2028';
  const conversations = [
    { uuid: 'first', name: tricky, updated_at: '2026-01-03T00:00:00.000Z', nested: [[{ a: '}' }], { b: ']' }], chat_messages: [] },
    { uuid: 'second', name: '第二条', updated_at: '2026-01-02T00:00:00.000Z', chat_messages: [{ text: tricky }] },
    { uuid: 'first', name: 'duplicate keeps the first', updated_at: '2026-01-01T00:00:00.000Z', chat_messages: [] },
  ];
  for (const [label, text] of [['compact', JSON.stringify(conversations)], ['pretty', JSON.stringify(conversations, null, 2)]]) {
    const exportPath = path.join(root, `${label}.json`);
    fs.writeFileSync(exportPath, text);
    const bytes = fs.readFileSync(exportPath);
    const rowsRead = readExport(exportPath);
    assert.deepEqual(rowsRead.map((row) => row.id), ['first', 'second'], label);
    for (const [index, row] of rowsRead.entries()) {
      assert.deepEqual(JSON.parse(bytes.subarray(row.range.start, row.range.end).toString('utf8')), conversations[index], label);
    }
  }
  const notArray = path.join(root, 'object.json');
  fs.writeFileSync(notArray, JSON.stringify({ uuid: 'first' }));
  assert.equal(readExport(notArray), null);
  const broken = path.join(root, 'broken.json');
  fs.writeFileSync(broken, '[{"uuid": "first"');
  assert.equal(readExport(broken), null);
});

test('import planning fits, cuts from the end, keeps one message, and rejects invalid windows', () => {
  assert.deepEqual(planImport(messagesWithTexts(['a'.repeat(30), 'b'.repeat(30)]), {
    contextWindow: 100,
  }), {
    fits: true, estimatedTokens: 20, keepFromIndex: 0, keepCount: 2, compressCount: 0,
  });

  assert.deepEqual(planImport(messagesWithTexts([
    'a'.repeat(90), 'b'.repeat(90), 'c'.repeat(90),
  ]), { contextWindow: 100 }), {
    fits: false, estimatedTokens: 90, keepFromIndex: 2, keepCount: 1, compressCount: 2,
  });

  assert.deepEqual(planImport(messagesWithTexts(['old', 'x'.repeat(300)]), {
    contextWindow: 100,
  }), {
    fits: false, estimatedTokens: 101, keepFromIndex: 1, keepCount: 1, compressCount: 1,
  });

  for (const contextWindow of [0, -1, 1.5, '100']) {
    assert.throws(() => planImport(messagesWithTexts(['text']), { contextWindow }), {
      name: 'TypeError', message: 'contextWindow must be a positive integer',
    });
  }
});

test('Claude Code compaction rows lead into the retained original chain', (t) => {
  const root = temporaryRoot(t);
  const messages = messagesWithTexts(['old fact', 'old answer', 'recent fact']);
  const summary = 'Earlier.';
  const result = toClaudeCodeSession(messages, {
    cwd: root,
    claudeHome: path.join(root, 'claude-home'),
    summary,
    keepFromIndex: 2,
  });
  const output = rows(result.path);

  assert.deepEqual(output.map((row) => row.type), ['system', 'user', 'user']);
  assert.equal(output[0].subtype, 'compact_boundary');
  assert.equal(output[0].content, 'Conversation compacted');
  assert.equal(output[0].parentUuid, null);
  assert.equal(output[0].logicalParentUuid, null);
  assert.equal(output[0].sessionId, result.sessionId);
  assert.equal(output[0].timestamp, '2026-01-01T00:00:02.000Z');
  assert.deepEqual(output[0].compactMetadata, {
    trigger: 'manual',
    preTokens: 11,
    postTokens: Math.ceil(Buffer.byteLength(summary, 'utf8') / 3) + 4,
    durationMs: 0,
    cumulativeDroppedTokens: 4,
  });
  assert.equal(output[1].parentUuid, output[0].uuid);
  assert.equal(output[1].message.content, summary);
  assert.equal(output[1].isCompactSummary, true);
  assert.equal(output[1].isVisibleInTranscriptOnly, true);
  assert.equal(output[2].parentUuid, output[1].uuid);
  assert.equal(output[2].message.content, 'recent fact');

  const options = { cwd: root, claudeHome: path.join(root, 'unused') };
  assert.throws(() => toClaudeCodeSession(messages, { ...options, summary }), {
    message: 'summary and keepFromIndex must be provided together',
  });
  assert.throws(() => toClaudeCodeSession(messages, { ...options, keepFromIndex: 2 }), {
    message: 'summary and keepFromIndex must be provided together',
  });
});

test('Claude Code compaction can retain no original messages', (t) => {
  const root = temporaryRoot(t);
  const messages = messagesWithTexts(['old fact', 'old answer']);
  const result = toClaudeCodeSession(messages, {
    cwd: root,
    claudeHome: path.join(root, 'claude-home'),
    summary: 'Only the compact memory remains.',
    keepFromIndex: messages.length,
  });
  const output = rows(result.path);

  assert.deepEqual(output.map((row) => row.type), ['system', 'user']);
  assert.equal(output[0].subtype, 'compact_boundary');
  assert.equal(output[0].parentUuid, null);
  assert.equal(output[1].isCompactSummary, true);
  assert.equal(output[1].message.content, 'Only the compact memory remains.');
  assert.doesNotMatch(fs.readFileSync(result.path, 'utf8'), /old fact|old answer/);
});

test('Pi compaction can retain no original messages', (t) => {
  const root = temporaryRoot(t);
  const messages = messagesWithTexts(['old fact', 'old answer']);
  const result = toPiSession(messages, {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
    summary: 'Only the compact memory remains.',
    keepFromIndex: messages.length,
    tokensBefore: 321,
  });
  const output = rows(result.path);

  assert.deepEqual(output.map((row) => row.type), ['session', 'compaction']);
  assert.equal(output[1].parentId, null);
  assert.equal(output[1].firstKeptEntryId, output[1].id);
  assert.equal(output[1].summary, 'Only the compact memory remains.');
  assert.equal(output[1].tokensBefore, 321);
  assert.doesNotMatch(fs.readFileSync(result.path, 'utf8'), /old fact|old answer/);
});

test('Pi compaction keeps the later messages before the checkpoint and Pi reads the summary then them', (t) => {
  const root = temporaryRoot(t);
  const messages = messagesWithTexts(['old fact', 'old answer', 'recent fact', 'recent answer']);
  const options = {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
    summary: 'EARLIER-SUMMARY',
  };
  const result = toPiSession(messages, { ...options, keepFromIndex: 2 });
  const output = rows(result.path);

  assert.deepEqual(output.map((row) => row.type), ['session', 'message', 'message', 'compaction']);
  assert.equal(output[0].timestamp, messages[0].timestamp);
  assert.deepEqual(output.slice(1, 3).map((row) => row.parentId), [null, output[1].id]);
  assert.equal(output[3].parentId, output[2].id);
  assert.equal(output[3].firstKeptEntryId, output[1].id);
  assert.equal(output[3].tokensBefore, messages.reduce((total, message) => total + message.estimatedTokens, 0));
  assert.doesNotMatch(fs.readFileSync(result.path, 'utf8'), /old fact|old answer/);

  const context = piPackage.SessionManager.open(result.path, path.join(root, 'reopened'))
    .buildSessionContext().messages;
  assert.deepEqual(context.map((message) => message.role), ['compactionSummary', 'user', 'assistant']);
  assert.equal(context[0].summary, 'EARLIER-SUMMARY');
  assert.equal(context[1].content, 'recent fact');
  assert.deepEqual(context[2].content, [{ type: 'text', text: 'recent answer' }]);

  for (const keepFromIndex of [-1, 5, 1.5]) {
    assert.throws(() => toPiSession(messages, { ...options, keepFromIndex }), {
      name: 'TypeError', message: 'keepFromIndex must identify a message boundary',
    });
  }
});

test('a Pi session without messages is stamped with the moment it was written', (t) => {
  const root = temporaryRoot(t);
  const before = new Date().toISOString();
  const result = toPiSession([], {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
  });
  const after = new Date().toISOString();
  const [header] = rows(result.path);

  assert.ok(before <= header.timestamp && header.timestamp <= after, header.timestamp);
});

test('Pi compaction writer places retained native rows before the checkpoint and rechains them', (t) => {
  const root = temporaryRoot(t);
  const retained = [
    {
      type: 'message', id: 'pi-user', parentId: 'old-parent', timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'RAW-USER' },
    },
    {
      type: 'message', id: 'pi-assistant', parentId: 'pi-user', timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant', content: [
          { type: 'thinking', thinking: 'RAW-THINKING', signature: 'RAW-SIGNATURE' },
          { type: 'toolCall', id: 'call', name: 'Read', arguments: { path: 'a' } },
        ],
      },
    },
    {
      type: 'message', id: 'pi-result', parentId: 'pi-assistant', timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'toolResult', content: [{ type: 'text', text: 'RAW-RESULT' }] },
    },
  ];
  const result = toPiSession([], {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
    summary: 'SUMMARY', keepFromIndex: 0, tokensBefore: 999, sessionTail: {
      entries: retained, estimatedTokens: 20,
    },
  });
  const output = rows(result.path);
  assert.deepEqual(output.map(row => row.type), ['session', 'message', 'message', 'message', 'compaction']);
  assert.deepEqual(output.slice(1, 4).map(row => row.message), retained.map(row => row.message));
  assert.deepEqual(output.slice(1, 4).map(row => row.parentId), [null, 'pi-user', 'pi-assistant']);
  assert.equal(output[4].parentId, 'pi-result');
  assert.equal(output[4].firstKeptEntryId, 'pi-user');
  assert.equal(output[4].tokensBefore, 999);
});

test('Pi compaction writer preserves projected native metadata rows', (t) => {
  const root = temporaryRoot(t);
  const sourceEntries = [
    {
      type: 'message', id: 'pi-user', parentId: 'old-parent', timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'RAW-USER' },
    },
    {
      type: 'message', id: 'pi-failed', parentId: 'pi-user', timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'Read', arguments: {} }] },
    },
    {
      type: 'message', id: 'pi-result', parentId: 'pi-failed', timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'call', content: [{ type: 'text', text: 'RAW-RESULT' }] },
    },
    {
      type: 'custom_message', id: 'pi-custom', parentId: 'pi-result', timestamp: '2026-01-01T00:00:04.000Z',
      customType: 'wake-context', content: 'RAW-CUSTOM', display: false,
    },
    {
      type: 'context_edit', id: 'pi-edit-failed', parentId: 'pi-custom', timestamp: '2026-01-01T00:00:05.000Z',
      targetId: 'pi-failed', replacement: null,
    },
    {
      type: 'context_edit', id: 'pi-edit-result', parentId: 'pi-edit-failed', timestamp: '2026-01-01T00:00:06.000Z',
      targetId: 'pi-result', replacement: null,
    },
    {
      type: 'message', id: 'pi-retry', parentId: 'pi-edit-result', timestamp: '2026-01-01T00:00:07.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'RETRY' }] },
    },
  ];
  const result = toPiSession([], {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
    summary: 'SUMMARY', keepFromIndex: 0, sessionTail: {
      entries: [sourceEntries[0], sourceEntries[6]], sourceEntries, estimatedTokens: 20,
    },
  });
  const output = rows(result.path);
  assert.deepEqual(output.map(row => row.type), [
    'session', 'message', 'message', 'message', 'custom_message', 'context_edit', 'context_edit', 'message', 'compaction',
  ]);
  assert.equal(output[4].content, 'RAW-CUSTOM');
  assert.deepEqual(output.slice(5, 7).map(row => row.targetId), ['pi-failed', 'pi-result']);
  assert.equal(output[8].firstKeptEntryId, 'pi-user');
});

test('Pi compaction writer accepts native system message rows in a retained tail', (t) => {
  const root = temporaryRoot(t);
  const sourceEntries = [
    {
      type: 'message', id: 'pi-user', parentId: 'old-parent', timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'RAW-USER' },
    },
    {
      type: 'message', id: 'pi-system', parentId: 'pi-user', timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'system', content: '', sections: [], toolsAdded: [], toolsRemoved: [] },
    },
    {
      type: 'message', id: 'pi-assistant', parentId: 'pi-system', timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'RAW-ASSISTANT' }] },
    },
  ];
  const result = toPiSession([], {
    sessionDir: path.join(root, 'pi'), cwd: root, provider: 'provider', model: 'model',
    summary: 'SUMMARY', keepFromIndex: 0, sessionTail: {
      entries: [sourceEntries[0], sourceEntries[2]], sourceEntries, estimatedTokens: 2,
    },
  });
  const output = rows(result.path);

  assert.deepEqual(output.map(row => row.type), ['session', 'message', 'message', 'message', 'compaction']);
  assert.deepEqual(output.slice(1, 4).map(row => row.id), ['pi-user', 'pi-system', 'pi-assistant']);
  assert.equal(output[2].message.role, 'system');
  assert.deepEqual(output.slice(1, 4).map(row => row.parentId), [null, 'pi-user', 'pi-system']);
});

test('Claude compaction writer places retained native rows before boundary and summary', (t) => {
  const root = temporaryRoot(t);
  const retained = [
    {
      type: 'user', uuid: 'claude-user', parentUuid: 'old', sessionId: 'old', cwd: '/old',
      message: { role: 'user', content: 'RAW-USER' },
    },
    {
      type: 'assistant', uuid: 'claude-assistant', parentUuid: 'claude-user', sessionId: 'old', cwd: '/old',
      message: {
        id: 'message', role: 'assistant', content: [
          { type: 'thinking', thinking: 'RAW-THINKING', signature: 'RAW-SIGNATURE' },
          { type: 'tool_use', id: 'tool', name: 'Read', input: { path: 'a' } },
        ],
      },
    },
    {
      type: 'user', uuid: 'claude-result', parentUuid: 'claude-assistant', sessionId: 'old', cwd: '/old',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'RAW-RESULT' }] },
    },
  ];
  const result = toClaudeCodeSession([], {
    cwd: path.join(root, 'work'), claudeHome: path.join(root, 'claude-home'),
    summary: 'SUMMARY', keepFromIndex: 0, tokensBefore: 999, sessionTail: {
      entries: retained, estimatedTokens: 20, deferredToolRecords: [
        {
          type: 'attachment', uuid: 'deferred-a', parentUuid: 'old-parent',
          sessionId: 'old-session', cwd: '/old', timestamp: '2026-01-01T00:00:04.000Z',
          attachment: { type: 'deferred_tools_record', entries: [{ name: 'ToolA', input_schema: {} }] },
        },
        {
          type: 'attachment', uuid: 'deferred-b', parentUuid: 'deferred-a',
          sessionId: 'old-session', cwd: '/old', timestamp: '2026-01-01T00:00:05.000Z',
          attachment: { type: 'deferred_tools_record', entries: [{ name: 'ToolB', input_schema: {} }] },
        },
      ],
    },
  });
  const output = rows(result.path);
  assert.deepEqual(output.map(row => row.type), [
    'user', 'assistant', 'user', 'system', 'user', 'attachment', 'attachment',
  ]);
  assert.deepEqual(output.slice(0, 3).map(row => row.message), retained.map(row => row.message));
  assert.deepEqual(output.slice(0, 3).map(row => row.parentUuid), [null, 'claude-user', 'claude-assistant']);
  assert.equal(output[3].logicalParentUuid, 'claude-result');
  assert.deepEqual(output[3].compactMetadata.preservedMessages.uuids, [
    'claude-user', 'claude-assistant', 'claude-result',
  ]);
  assert.equal(output[4].parentUuid, output[3].uuid);
  assert.equal(output[4].message.content, 'SUMMARY');
  assert.deepEqual(output.slice(5).map(row => row.uuid), ['deferred-a', 'deferred-b']);
  assert.deepEqual(output.slice(5).map(row => row.parentUuid), [output[4].uuid, 'deferred-a']);
  assert.deepEqual(output.slice(5).map(row => row.sessionId), [result.sessionId, result.sessionId]);
  assert.deepEqual(output.slice(5).map(row => row.cwd), [path.resolve(root, 'work'), path.resolve(root, 'work')]);
  assert.deepEqual(output.slice(5).map(row => row.attachment.entries[0].name), ['ToolA', 'ToolB']);
  assert.deepEqual(output[3].compactMetadata.preservedMessages.uuids, [
    'claude-user', 'claude-assistant', 'claude-result',
  ]);
});

test('compression chunks honor the half-window boundary without splitting a message', () => {
  const exact = chunkCompressionMessages(messagesWithTexts([
    'a'.repeat(15), 'b'.repeat(15), 'RETAINED',
  ]), { keepFromIndex: 2, contextWindow: 20 });
  assert.equal(exact.length, 1);
  assert.deepEqual(exact[0].map(({ estimatedTokens }) => estimatedTokens), [5, 5]);

  const oversized = chunkCompressionMessages(messagesWithTexts([
    'x'.repeat(33), 'y'.repeat(3), 'RETAINED',
  ]), { keepFromIndex: 2, contextWindow: 20 });
  assert.equal(oversized.length, 2);
  assert.equal(oversized[0][0].text, 'x'.repeat(33));
  assert.equal(oversized[0][0].estimatedTokens, 11);
  assert.equal(oversized[1][0].text, 'y'.repeat(3));
});

test('compression prompts keep the skill first and roll the previous summary forward', () => {
  const chunks = chunkCompressionMessages(messagesWithTexts([
    'EARLY_USER', 'EARLY_ASSISTANT', 'RETAINED',
  ]), { keepFromIndex: 2, contextWindow: 12 });
  assert.equal(chunks.length, 2);

  const first = buildCompressPrompt(chunks[0]);
  const second = buildCompressPrompt(chunks[1], { previousSummary: 'FIRST_SUMMARY' });
  assert.ok(first.startsWith('# Conversation compression'));
  assert.match(first, /Write in the first person/);
  assert.match(first, /\[2026-01-01T00:00:01\.000Z\] User:\nEARLY_USER/);
  assert.doesNotMatch(first, /Previous compact memory|FIRST_SUMMARY|RETAINED/);
  assert.ok(second.startsWith('# Conversation compression'));
  assert.match(second, /## Previous compact memory\n\nFIRST_SUMMARY/);
  assert.match(second, /\[2026-01-01T00:00:02\.000Z\] Assistant:\nEARLY_ASSISTANT/);
  assert.doesNotMatch(second, /RETAINED/);
});

function writeExport(root, name, content) {
  const file = path.join(root, name);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

function said(messages) {
  return messages.map(({ role, text }) => `${role}: ${text}`);
}

function chatGptMessage(role, text, extra = {}) {
  return { author: { role }, content: { content_type: 'text', parts: [text] }, create_time: extra.time ?? 1_700_000_000, ...extra };
}

test('a ChatGPT export imports only the path the user kept, without children and without hidden turns', (t) => {
  const root = temporaryRoot(t);
  const kept = {
    id: 'kept', title: 'Kept path', create_time: 1_700_000_000, update_time: 1_700_000_900, current_node: 'a3',
    mapping: {
      root: { parent: null, message: null },
      system: { parent: 'root', message: chatGptMessage('system', 'SYSTEM PROMPT', { weight: 0 }) },
      context: { parent: 'system', message: chatGptMessage('user', 'CUSTOM INSTRUCTIONS', { metadata: { is_visually_hidden_from_conversation: true } }) },
      u1: { parent: 'context', message: chatGptMessage('user', 'first question') },
      oldAnswer: { parent: 'u1', message: chatGptMessage('assistant', 'REGENERATED AWAY') },
      thought: { parent: 'u1', message: chatGptMessage('assistant', 'THINKING', { channel: 'commentary' }) },
      call: { parent: 'thought', message: chatGptMessage('assistant', 'TOOL CALL', { recipient: 'python' }) },
      output: { parent: 'call', message: chatGptMessage('tool', 'TOOL OUTPUT') },
      a1: { parent: 'output', message: chatGptMessage('assistant', 'kept answer') },
      u2: { parent: 'a1', message: { author: { role: 'user' }, create_time: 1_700_000_500, content: { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer' }, 'look at this'] } } },
      code: { parent: 'u2', message: { author: { role: 'assistant' }, content: { content_type: 'code', text: 'CODE BLOCK' } } },
      a3: { parent: 'code', message: chatGptMessage('assistant', 'last answer') },
      dangling: { parent: 'a3', message: chatGptMessage('user', 'NEVER SENT') },
    },
  };
  const noCurrent = {
    conversation_id: 'no-current', title: 'Latest leaf', create_time: 1_700_000_000,
    mapping: {
      q: { parent: null, message: chatGptMessage('user', 'q') },
      early: { parent: 'q', message: chatGptMessage('assistant', 'EARLY LEAF', { time: 1_700_000_010 }) },
      late: { parent: 'q', message: chatGptMessage('assistant', 'late leaf', { time: 1_700_000_020 }) },
    },
  };
  const unknownCurrent = { ...noCurrent, conversation_id: 'unknown-current', current_node: 'gone' };
  const rowsRead = readExport(writeExport(root, 'conversations-000.json', [kept, noCurrent, unknownCurrent]));
  assert.deepEqual(rowsRead.map((row) => row.id), ['kept', 'no-current', 'unknown-current']);
  assert.equal(rowsRead[0].format, require('../kit/import/chatGptWebExport'));
  assert.deepEqual(said(rowsRead[0].messages), [
    'user: first question',
    'assistant: kept answer',
    'user: [image not included in export]\n\nlook at this',
    'assistant: last answer',
  ]);
  assert.equal(rowsRead[0].messageCount, 4);
  assert.equal(rowsRead[0].title, 'Kept path');
  assert.equal(rowsRead[0].updatedAt, new Date(1_700_000_900_000).toISOString());
  assert.deepEqual(said(rowsRead[1].messages), ['user: q', 'assistant: late leaf']);
  assert.deepEqual(said(rowsRead[2].messages), ['user: q', 'assistant: late leaf']);
});

function deepSeekNode(parent, children, fragments, extra = {}) {
  return { parent, children, message: fragments && { inserted_at: '2026-02-09T15:17:15.356000+08:00', fragments, ...extra } };
}

test('a DeepSeek export follows the last child, drops thinking and search, and is not read as ChatGPT', (t) => {
  const root = temporaryRoot(t);
  const branched = {
    id: 'deep-one', title: '深度', inserted_at: '2026-02-09T15:17:15.356000+08:00', updated_at: '2026-02-10T08:00:00+08:00',
    mapping: {
      root: deepSeekNode(null, ['1'], null),
      1: deepSeekNode('root', ['2', '3'], [{ type: 'REQUEST', content: 'question' }]),
      2: deepSeekNode('1', [], [{ type: 'RESPONSE', content: 'EARLIER VERSION' }]),
      3: deepSeekNode('1', ['4'], [{ type: 'THINK', content: 'THINKING' }, { type: 'SEARCH', results: [{ url: 'x' }] }, { type: 'RESPONSE', content: 'newest version' }]),
      4: deepSeekNode('3', ['5'], [{ type: 'REQUEST', content: 'follow up' }]),
      5: { parent: '4', children: [], message: { author: { role: 'assistant' }, content: 'plain content' } },
    },
  };
  const selected = {
    id: 'deep-two', title: 'current', inserted_at: '2026-02-01T00:00:00Z', current_node: '2',
    mapping: { ...branched.mapping, 1: deepSeekNode('root', ['2', '3'], [{ type: 'REQUEST', content: 'question' }]) },
  };
  const rowsRead = readExport(writeExport(root, 'conversations.json', [branched, selected]));
  assert.deepEqual(rowsRead.map((row) => row.id), ['deep-one', 'deep-two']);
  assert.ok(rowsRead.every((row) => row.format === require('../kit/import/deepSeekWebExport')));
  assert.deepEqual(said(rowsRead[0].messages), [
    'user: question', 'assistant: newest version', 'user: follow up', 'assistant: plain content',
  ]);
  assert.equal(rowsRead[0].messages[0].timestamp, '2026-02-09T07:17:15.356Z');
  assert.equal(rowsRead[0].createdAt, '2026-02-09T07:17:15.356Z');
  assert.equal(rowsRead[0].updatedAt, '2026-02-10T00:00:00.000Z');
  assert.deepEqual(said(rowsRead[1].messages), ['user: question', 'assistant: EARLIER VERSION']);
});

test('a DeepSeek reply made only of TEXT fragments, with no author, is the assistant', (t) => {
  const root = temporaryRoot(t);
  const conversation = {
    id: 'deep-text', title: 'text', inserted_at: '2026-02-02T00:00:00Z',
    mapping: {
      root: deepSeekNode(null, ['q'], null),
      q: deepSeekNode('root', ['a'], [{ type: 'REQUEST', content: 'q' }]),
      a: deepSeekNode('q', [], [{ type: 'TEXT', content: 'text answer' }]),
    },
  };
  const [row] = readExport(writeExport(root, 'conversations.json', [conversation]));
  assert.deepEqual(said(row.messages), ['user: q', 'assistant: text answer']);
});

test('a Claude message that is only whitespace is dropped like an empty one', () => {
  assert.deepEqual(messagesWithTexts(['question', '  \n ', 'more']).map((message) => `${message.role}: ${message.text}`), [
    'user: question\n\nmore',
  ]);
});

test('a Grok export reads only its conversations array, walks back from the leaf, and sorts unbranched replies by time', (t) => {
  const root = temporaryRoot(t);
  const response = (fields) => ({ response: fields });
  const grok = {
    projects: [{ id: 'NOT A CONVERSATION' }],
    conversations: [
      {
        conversation: { id: 'grok-branched', title: 'Branched', create_time: '2026-01-01T00:00:00Z', modify_time: { $date: { $numberLong: '1767312000000' } }, leaf_response_id: 'r4' },
        responses: [
          response({ _id: 'r1', sender: 'human', message: 'question', create_time: '2026-01-01T00:00:01Z' }),
          response({ _id: 'r2', parent_response_id: 'r1', sender: 'ASSISTANT', message: 'REGENERATED AWAY', create_time: '2026-01-01T00:00:02Z' }),
          response({ _id: 'r3', parent_response_id: 'r1', sender: 'ASSISTANT', message: 'kept answer', create_time: '2026-01-01T00:00:03Z' }),
          response({ _id: 'r4', parent_response_id: 'r3', sender: 'system', message: 'UNKNOWN SENDER', create_time: '2026-01-01T00:00:04Z' }),
        ],
      },
      {
        conversation: { id: 'grok-flat', title: 'Flat', create_time: 1767225600000 },
        responses: [
          response({ _id: 'f3', sender: 'assistant', message: 'third', create_time: { $date: { $numberLong: '1767225603000' } } }),
          response({ _id: 'f1', sender: 'human', message: 'first', create_time: '2026-01-01T00:00:01Z' }),
          response({ _id: 'f2', sender: 'assistant', message: 'second', create_time: 1767225602000 }),
        ],
      },
      {
        conversation: { id: 'grok-no-leaf', title: 'No leaf' },
        responses: [
          response({ _id: 'n1', sender: 'human', message: 'q', create_time: '2026-01-01T00:00:01Z' }),
          response({ _id: 'n2', parent_response_id: 'n1', sender: 'assistant', message: 'late leaf', create_time: '2026-01-01T00:00:09Z' }),
          response({ _id: 'n3', parent_response_id: 'n1', sender: 'assistant', message: 'EARLY LEAF', create_time: '2026-01-01T00:00:05Z' }),
        ],
      },
    ],
    settings: { nested: [{ conversation: {}, responses: [] }] },
  };
  const rowsRead = readExport(writeExport(root, 'prod-grok-backend.json', grok));
  assert.deepEqual(rowsRead.map((row) => row.id), ['grok-branched', 'grok-flat', 'grok-no-leaf']);
  assert.ok(rowsRead.every((row) => row.format === require('../kit/import/grokWebExport')));
  assert.deepEqual(said(rowsRead[0].messages), ['user: question', 'assistant: kept answer']);
  assert.equal(rowsRead[0].updatedAt, '2026-01-02T00:00:00.000Z');
  assert.deepEqual(said(rowsRead[1].messages), ['user: first', 'assistant: second\n\nthird']);
  assert.equal(rowsRead[1].createdAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(said(rowsRead[2].messages), ['user: q', 'assistant: late leaf']);

  const twice = JSON.stringify(grok).replace('"settings"', `"conversations":${JSON.stringify(grok.conversations)},"settings"`);
  assert.equal(readExport(writeExport(root, 'two-arrays.json', twice)), null);
});

test('a JSONL, JSON array, Markdown or text dialogue is one conversation titled by its file name', (t) => {
  const root = temporaryRoot(t);
  const jsonl = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'User', content: 'hello', timestamp: '2026-03-01T00:00:00Z' },
    { role: 'assistant', content: [{ type: 'text', text: 'hi' }, { type: 'image_url' }], created_at: 1_772_323_201 },
    { role: 'tool', content: 'TOOL' },
    { role: 'bot', parts: ['part one', 'part two'] },
  ].map((record) => JSON.stringify(record)).join('\r\n');
  const [lines] = readExport(writeExport(root, 'my chat.jsonl', `\n${jsonl}\n\n`));
  assert.deepEqual({ id: lines.id, title: lines.title, createdAt: lines.createdAt, range: lines.range }, {
    id: null, title: 'my chat', createdAt: MODIFIED_AT, range: null,
  });
  assert.deepEqual(said(lines.messages), ['user: hello', 'assistant: hi\n\npart one\n\npart two']);
  assert.deepEqual(lines.messages.map((message) => message.timestamp), ['2026-03-01T00:00:00.000Z', '2026-03-01T00:00:01.000Z']);

  const [array] = readExport(writeExport(root, 'array.json', [{ role: 'human', text: 'q' }, { role: 'ai', content: { text: 'a' } }]));
  assert.deepEqual(said(array.messages), ['user: q', 'assistant: a']);

  const markdown = [
    '# Exported chat', '', 'Intro line before any speaker.', '',
    '**User:** first line', 'second line', '', '```', 'Assistant: inside a code block', '```', '', '---', '',
    '## Assistant', 'the answer', '', '---', '',
    '用户：中文问题', '助手： 中文回答', '---', '',
  ].join('\n');
  const [md] = readExport(writeExport(root, 'notes.md', markdown));
  assert.deepEqual(said(md.messages), [
    'user: first line\nsecond line\n\n```\nAssistant: inside a code block\n```',
    'assistant: the answer',
    'user: 中文问题',
    'assistant: 中文回答',
  ]);
  const [page] = readExport(writeExport(root, 'page.txt', 'You said:\nhello there\nChatGPT said:\nhi back\n'));
  assert.deepEqual(said(page.messages), ['user: hello there', 'assistant: hi back']);
  assert.equal(page.messageCount, 2);
});

test('files no reader recognizes are refused instead of listing something wrong', (t) => {
  const root = temporaryRoot(t);
  const refused = {
    'empty.json': '',
    'blank.txt': '\n\n',
    'object.json': { conversations: 'none' },
    'unknown-array.json': [{ header: 'Gemini Apps', title: 'Used Gemini Apps' }],
    'empty-array.json': [],
    'unknown-role.jsonl': '{"role":"user","content":"q"}\n{"role":"narrator","content":"x"}\n',
    'one-side.jsonl': '{"role":"user","content":"q"}\n',
    'no-role.jsonl': '{"type":"user","message":{"role":"user","content":"q"}}\n{"type":"assistant","message":{"role":"assistant","content":"a"}}\n',
    'plain.md': '# Notes\n\nSome text without speakers.\n',
    'only-code.md': '```\nUser: q\nAssistant: a\n```\n',
    'mixed.json': [{ uuid: 'c', chat_messages: [] }, { id: 'g', mapping: {} }],
  };
  for (const [name, content] of Object.entries(refused)) {
    assert.equal(readExport(writeExport(root, name, content)), null, name);
  }
});

test('the generic web-export readers name no provider; providers live in their own descriptors', () => {
  for (const name of [
    'readWebExport', 'readWebExportConversation', 'exportElementRanges', 'wholeFileMessages', 'messagesFromRecords',
    'joinTurns', 'contentText', 'exportText', 'exportTime', 'unixSecondsTime', 'mappingNode', 'mappingPathTo', 'parseJson',
    'isObject', 'readHandleFromStart',
  ]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'kit', 'import', `${name}.js`), 'utf8');
    assert.doesNotMatch(source, /claude|chatgpt|openai|gemini|deepseek|grok/i, name);
  }
});
