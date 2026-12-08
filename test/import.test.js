const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readClaudeWebExport = require('../kit/import/readClaudeWebExport');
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

test('the reader sorts every conversation once and keeps empty ones', () => {
  const result = readClaudeWebExport(fixturePath);
  assert.equal(result.total, 4);
  assert.deepEqual(result.items.map((item) => item.uuid), [
    'conversation-empty', 'conversation-blocks', 'conversation-middle', 'conversation-old',
  ]);
  assert.equal(result.items[0].messageCount, 0);
  assert.ok(result.items.every((item) => Number.isFinite(item.estimatedTokens)));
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

  const result = readClaudeWebExport(exportPath);
  assert.deepEqual(result.items.map(({ uuid, estimatedTokens }) => ({ uuid, estimatedTokens })), [
    { uuid: 'english', estimatedTokens: 2 },
    { uuid: 'chinese', estimatedTokens: 2 },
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
    const { ranges } = readClaudeWebExport(exportPath);
    assert.deepEqual([...ranges.keys()], ['first', 'second'], label);
    assert.deepEqual(JSON.parse(bytes.subarray(ranges.get('first').start, ranges.get('first').end).toString('utf8')), conversations[0], label);
    assert.deepEqual(JSON.parse(bytes.subarray(ranges.get('second').start, ranges.get('second').end).toString('utf8')), conversations[1], label);
  }
  const notArray = path.join(root, 'object.json');
  fs.writeFileSync(notArray, JSON.stringify({ uuid: 'first' }));
  assert.throws(() => readClaudeWebExport(notArray), { name: 'TypeError', message: 'Claude web export must be an array' });
  const broken = path.join(root, 'broken.json');
  fs.writeFileSync(broken, '[{"uuid": "first"');
  assert.throws(() => readClaudeWebExport(broken), SyntaxError);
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
