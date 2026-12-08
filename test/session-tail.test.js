require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readSessionTailCore = require('../kit/import/readSessionTail');
const toClaudeCodeSession = require('../kit/import/toClaudeCodeSession');
const { packageDirectory } = require('../src/lib/PiPackage');
const { piRoundTrip } = require('./fixtures/session-tail/record-session-tail-runtime');

const PI_PACKAGE_DIRECTORY = packageDirectory(path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
));
function readSessionTail(file, runner, options = {}) {
  return readSessionTailCore(file, runner, runner === 'pi'
    ? { ...options, piPackageDirectory: PI_PACKAGE_DIRECTORY }
    : options);
}

function rootFor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-session-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeRows(t, rows) {
  const root = rootFor(t);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function fixture(name) {
  return path.join(__dirname, 'fixtures', 'session-tail', name);
}

function nativePiExpectedTail(t, file) {
  const root = rootFor(t);
  const pi = require(path.join(PI_PACKAGE_DIRECTORY, 'dist', 'index.js'));
  const session = pi.SessionManager.open(file, path.join(root, 'sessions'));
  const projection = session.buildSessionProjection();
  const sourceEntries = projection.entries.map(entry => entry.sourceEntry);
  const startIndex = sourceEntries[0]?.type === 'compaction' ? 1 : 0;
  const cutPoint = pi.findCutPoint(sourceEntries, startIndex, sourceEntries.length, 20_000);
  const firstKeptEntry = sourceEntries[cutPoint.firstKeptEntryIndex];
  if (!firstKeptEntry) return [];
  const activePath = session.getBranch();
  const activeStartIndex = activePath.findIndex(entry => entry.id === firstKeptEntry.id);
  assert.notEqual(activeStartIndex, -1);
  return activePath.slice(activeStartIndex).filter(entry => entry.type !== 'compaction');
}

function contentSignature(content) {
  if (typeof content === 'string') {
    return /MARK-[\w-]+/.exec(content)?.[0] || 'text';
  }
  const blocks = content || [];
  return blocks.map(block => {
    if (!block || typeof block !== 'object') return String(block);
    if (block.type === 'text') {
      const marker = /MARK-[\w-]+/.exec(block.text || '')?.[0];
      return marker ? `text|${marker}` : 'text';
    }
    if (block.type === 'thinking') return `thinking:${block.thinking}`;
    if (block.type === 'toolCall' || block.type === 'tool_use') return `tool_use:${block.id}`;
    if (block.type === 'toolResult' || block.type === 'tool_result') return `tool_result:${block.tool_use_id}`;
    return block.type;
  }).join('|');
}

function messageSignature(message) {
  return `${message.role}:${contentSignature(message.content)}`;
}

function messageBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

function deferredToolExchange(messages, names) {
  const callIds = new Set();
  for (const message of messages) {
    if (message?.role !== 'assistant') continue;
    for (const block of messageBlocks(message.content)) {
      if (block?.type !== 'tool_use') continue;
      const searchedName = typeof block.input?.query === 'string'
        ? block.input.query.replace(/^select:/, '')
        : null;
      if (names.has(block.name) || names.has(searchedName)) callIds.add(block.id);
    }
  }
  return messages.flatMap(message => {
    const blocks = messageBlocks(message?.content);
    const matched = blocks.some(block => (
      block?.type === 'tool_use' && callIds.has(block.id)
    ) || (
      block?.type === 'tool_result' && callIds.has(block.tool_use_id)
    ));
    return matched ? [{ role: message.role, blocks }] : [];
  });
}

function withoutCacheControl(block) {
  if (!block || typeof block !== 'object' || !('cache_control' in block)) return block;
  const copy = { ...block };
  delete copy.cache_control;
  return copy;
}

function normalizePiMessage(message) {
  if (message.role === 'toolResult') {
    return {
      role: 'user',
      content: messageBlocks(message.content).map(block => ({
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: block.text ?? block.content ?? block,
        is_error: false,
      })),
    };
  }
  return {
    role: message.role,
    content: messageBlocks(message.content).map(block => {
      if (block?.type === 'toolCall') {
        return {
          type: 'tool_use', id: block.id, name: block.name, input: block.arguments,
        };
      }
      if (block?.type === 'thinking' && block.thinkingSignature !== undefined) {
        return withoutCacheControl({
          type: 'thinking', thinking: block.thinking, signature: block.thinkingSignature,
        });
      }
      return withoutCacheControl(block);
    }),
  };
}

function normalizePiMessages(messages) {
  const visible = messages
    .filter(message => message.role !== 'system')
    .filter(message => !(message.role === 'user'
      && message.content?.[0]?.text?.startsWith('The conversation history before this point was compacted')))
    .map(normalizePiMessage);
  return visible;
}

function cleanClaudeRequestContent(content, summaries) {
  let probeFound = false;
  return messageBlocks(content).flatMap(block => {
    if (probeFound) return [];
    if (!block || typeof block !== 'object') return [block];
    if (block.type !== 'text' || typeof block.text !== 'string') return [withoutCacheControl(block)];
    if (block.text.startsWith('<system-reminder>')) return [];
    const summary = summaries.find(candidate => block.text.startsWith(candidate));
    if (summary) {
      const remainder = block.text.slice(summary.length);
      if (!remainder.trim()) return [];
      block = { ...block, text: remainder };
    }
    const marker = /MARK-probe-[\w-]+/.exec(block.text);
    if (marker) probeFound = true;
    const text = marker
      ? marker[0]
      : /^<(?:local-command|command-name)/.test(block.text)
        || block.text.startsWith('<local-command-stdout>')
        ? block.text.trimEnd()
        : block.text;
    if (!text) return [];
    return [withoutCacheControl({ ...block, text })];
  });
}

function isClaudeNoResponseMessage(message) {
  return message.role === 'assistant'
    && message.content.length > 0
    && message.content.every(block => block?.type === 'text'
      && block.text === 'No response requested.');
}

function normalizeClaudeRequestMessages(messages, summaries, persistedNoResponseCount = 0) {
  let keptNoResponses = 0;
  return messages
    .filter(message => message.role !== 'system')
    .map(message => ({
      role: message.role,
      content: cleanClaudeRequestContent(message.content, summaries),
    }))
    .filter(message => {
      if (!isClaudeNoResponseMessage(message)) return true;
      keptNoResponses += 1;
      return keptNoResponses <= persistedNoResponseCount;
    })
    .filter(message => message.content.length > 0)
    .reduce((merged, message) => {
      const previous = merged.at(-1);
      if (previous?.role === message.role && message.role === 'user') {
        previous.content.push(...message.content);
      } else {
        merged.push(message);
      }
      return merged;
    }, []);
}

function persistedClaudeNoResponseCount(file, probe) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const probeIndex = rows.findIndex(row => JSON.stringify(row).includes(probe));
  const history = probeIndex < 0 ? rows : rows.slice(0, probeIndex);
  return history.filter(row => row.type === 'assistant'
    && isClaudeNoResponseMessage({
      role: row.message?.role,
      content: messageBlocks(row.message?.content),
    })).length;
}

function beforeProbe(messages, probe) {
  const result = [];
  for (const message of messages) {
    const content = messageBlocks(message.content);
    const markerIndex = content.findIndex(block => typeof block?.text === 'string'
      && block.text.includes(probe));
    if (markerIndex < 0) {
      result.push(message);
      continue;
    }
    const prefix = content.slice(0, markerIndex);
    if (prefix.length) result.push({ ...message, content: prefix });
    break;
  }
  return result;
}

function normalizeClaudeReaderMessages(entries) {
  const normalized = entries.map(row => ({
    role: row.message.role,
    messageId: row.message.id,
    content: messageBlocks(row.message.content).map(block => {
      if (block?.type !== 'text' || typeof block.text !== 'string') {
        return withoutCacheControl(block);
      }
      const marker = /MARK-probe-[\w-]+/.exec(block.text);
      const text = marker
        ? marker[0]
        : /^<(?:local-command|command-name)/.test(block.text)
          || block.text.startsWith('<local-command-stdout>')
          ? block.text.trimEnd()
          : block.text;
      return withoutCacheControl({ ...block, text });
    }),
  }));
  const merged = [];
  for (const message of normalized) {
    const previous = merged.at(-1);
    if (previous?.role === 'assistant' && message.role === 'assistant'
        && previous.messageId === message.messageId) {
      previous.content.push(...message.content);
    } else if (previous?.role === 'user' && message.role === 'user') {
      previous.content.push(...message.content);
    } else {
      merged.push({ ...message });
    }
  }
  return merged.map(({ role, content }) => ({ role, content }));
}

function fixtureSummaryMessages(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    .filter(row => row.isCompactSummary === true)
    .map(row => row.message?.content)
    .filter(content => typeof content === 'string');
}

function dropClaudeThinkingNotSent(actual, expected) {
  let assistantIndex = 0;
  return actual.map(message => {
    if (message.role !== 'assistant') return message;
    const expectedAssistant = expected.filter(item => item.role === 'assistant')[assistantIndex];
    assistantIndex += 1;
    if (expectedAssistant?.content.some(block => block?.type === 'thinking')) return message;
    return {
      ...message,
      content: message.content.filter(block => block?.type !== 'thinking'),
    };
  });
}

function mergeRecordedMessages(entries, runner) {
  const merged = [];
  for (const row of entries) {
    const message = row.message;
    if (!message) continue;
    const signature = messageSignature(message);
    const previous = merged.at(-1);
    const sameClaudeAssistant = runner === 'claude'
      && message.role === 'assistant'
      && previous?.role === 'assistant'
      && previous.messageId === message.id;
    const sameClaudeToolResult = runner === 'claude'
      && message.role === 'user'
      && Array.isArray(message.content)
      && message.content.some(block => block?.type === 'tool_result')
      && previous?.role === 'user'
      && previous.toolResult;
    if (sameClaudeAssistant || sameClaudeToolResult) {
      previous.signature += `|${contentSignature(message.content)}`;
      continue;
    }
    merged.push({
      role: message.role,
      messageId: message.id,
      toolResult: sameClaudeToolResult || (runner === 'claude'
        && message.role === 'user'
        && Array.isArray(message.content)
        && message.content.some(block => block?.type === 'tool_result')),
      signature,
    });
  }
  return merged.map(item => `${item.role}:${item.signature.split(':').slice(1).join(':')}`);
}

function piMessage(id, parentId, role, content, extra = {}) {
  return {
    type: 'message', id, parentId, timestamp: `2026-10-01T00:00:0${id}.000Z`,
    message: { role, content, ...extra },
  };
}

test('Pi tail follows the active compaction branch and keeps native rows plus tool results', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('old', null, 'user', 'OLD-SUMMARIZED'),
    { type: 'usage', id: 'usage', parentId: 'old', timestamp: '2026-10-01T00:00:01.000Z', kind: 'context' },
    {
      type: 'compaction', id: 'compact', parentId: 'usage', timestamp: '2026-10-01T00:00:02.000Z',
      summary: 'DO-NOT-COPY', firstKeptEntryId: 'old', tokensBefore: 100,
    },
    piMessage('user', 'compact', 'user', 'KEEP-USER'),
    piMessage('assistant', 'user', 'assistant', [
      { type: 'thinking', thinking: 'KEEP-THINKING', signature: 'KEEP-SIGNATURE' },
      { type: 'toolCall', id: 'call-1', name: 'Read', arguments: { path: '/work/a' } },
    ]),
    piMessage('result', 'assistant', 'toolResult', [{ type: 'text', text: 'KEEP-RESULT' }], { toolCallId: 'call-1' }),
    piMessage('last', 'result', 'user', 'KEEP-LAST'),
    { type: 'custom', id: 'custom', parentId: 'last', timestamp: '2026-10-01T00:00:08.000Z', data: 'NO' },
  ];
  const file = writeRows(t, rows);

  const result = readSessionTail(file, 'pi');
  assert.deepEqual(result.entries.map(row => row.id), [
    'old', 'usage', 'user', 'assistant', 'result', 'last', 'custom',
  ]);
  assert.equal(result.entries.some(row => row.type === 'compaction'), false);
  assert.deepEqual(result.entries[3].message.content, rows[5].message.content);
  assert.equal(result.entries[4].message.role, 'toolResult');
});

test('Pi tail uses the native cut point across retained older compactions', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('u1', null, 'user', 'FIRST-USER'),
    piMessage('a1', 'u1', 'assistant', 'FIRST-ANSWER'),
    {
      type: 'compaction', id: 'c1', parentId: 'a1', timestamp: '2026-10-01T00:00:02.000Z',
      summary: 'EARLIER-SUMMARY', firstKeptEntryId: 'u1', tokensBefore: 20,
    },
    piMessage('u2', 'c1', 'user', 'SECOND-USER'),
    {
      type: 'compaction', id: 'c2', parentId: 'u2', timestamp: '2026-10-01T00:00:04.000Z',
      summary: 'LATEST-SUMMARY', firstKeptEntryId: 'u1', tokensBefore: 30,
    },
    piMessage('a2', 'c2', 'assistant', 'SECOND-ANSWER'),
  ];
  const file = writeRows(t, rows);
  const expected = nativePiExpectedTail(t, file);
  const actual = readSessionTail(file, 'pi');

  assert.deepEqual(actual.sourceEntries, expected);
});

test('Pi tail recognizes custom messages and context edits as path metadata', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('user', null, 'user', 'KEEP-USER'),
    piMessage('assistant', 'user', 'assistant', [{ type: 'text', text: 'KEEP-ASSISTANT' }]),
    {
      type: 'custom_message', id: 'custom-message', parentId: 'assistant',
      timestamp: '2026-10-01T00:00:03.000Z', customType: 'wake-context',
      content: 'Injected context', display: false,
    },
    {
      type: 'context_edit', id: 'context-edit', parentId: 'custom-message',
      timestamp: '2026-10-01T00:00:04.000Z', targetId: 'custom-message', replacement: null,
    },
    piMessage('current', 'context-edit', 'user', 'KEEP-CURRENT'),
  ];

  const result = readSessionTail(writeRows(t, rows), 'pi');
  assert.deepEqual(result.entries.map(row => row.id), [
    'user', 'assistant', 'custom-message', 'context-edit', 'current',
  ]);
  assert.deepEqual(result.sourceEntries.map(row => row.id), [
    'user', 'assistant', 'custom-message', 'context-edit', 'current',
  ]);
});

test('Pi tail can keep every active-path entry after an exact fork boundary', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('before', null, 'user', 'BEFORE-FORK'),
    piMessage('boundary', 'before', 'assistant', 'FORK-BOUNDARY'),
    piMessage('after-user', 'boundary', 'user', 'AFTER-USER'),
    piMessage('after-assistant', 'after-user', 'assistant', 'AFTER-ASSISTANT'),
    {
      type: 'custom_message', id: 'after-custom', parentId: 'after-assistant',
      timestamp: '2026-10-01T00:00:05.000Z', customType: 'fixture',
      content: 'AFTER-CUSTOM', display: false,
    },
  ];

  const result = readSessionTail(writeRows(t, rows), 'pi', { afterEntryId: 'boundary' });

  assert.deepEqual(result.sourceEntries.map(row => row.id), [
    'after-user', 'after-assistant', 'after-custom',
  ]);
  assert.equal(JSON.stringify(result.sourceEntries).includes('BEFORE-FORK'), false);
  assert.ok(result.estimatedTokens > 0);
});

test('Pi tail leaves tool-declaration system rows behind on both cut paths', t => {
  const declaration = (id, parentId) => ({
    type: 'message', id, parentId, timestamp: '2026-10-01T00:00:03.000Z',
    message: {
      role: 'system', content: '', toolsAdded: [{ name: 'background_run' }],
      toolsRemoved: [{ name: 'bash' }],
    },
  });
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('1', null, 'user', 'FIRST'),
    piMessage('2', '1', 'assistant', 'SECOND'),
    declaration('declared', '2'),
    piMessage('4', 'declared', 'user', 'FOURTH'),
    piMessage('5', '4', 'assistant', 'FIFTH'),
  ];
  const file = writeRows(t, rows);

  const native = readSessionTail(file, 'pi');
  assert.deepEqual(native.sourceEntries.map(row => row.id), ['1', '2', '4', '5']);
  const forked = readSessionTail(file, 'pi', { afterEntryId: '1' });
  assert.deepEqual(forked.sourceEntries.map(row => row.id), ['2', '4', '5']);
  assert.ok(forked.estimatedTokens > 0);
});

test('Pi tail rejects a fork boundary outside the active path', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('root', null, 'user', 'ROOT'),
    piMessage('abandoned', 'root', 'assistant', 'ABANDONED'),
    piMessage('active', 'root', 'assistant', 'ACTIVE'),
  ];

  assert.throws(
    () => readSessionTail(writeRows(t, rows), 'pi', { afterEntryId: 'abandoned' }),
    /boundary is not on the active path/,
  );
});

test('Pi tail keeps custom messages in the native projection and token budget', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    {
      type: 'custom_message', id: 'custom-message', parentId: null,
      timestamp: '2026-10-01T00:00:00.000Z', customType: 'wake-context',
      content: 'VISIBLE-CUSTOM', display: false,
    },
    piMessage('current', 'custom-message', 'user', 'KEEP-CURRENT'),
  ];

  const result = readSessionTail(writeRows(t, rows), 'pi');
  assert.deepEqual(result.entries.map(row => row.id), ['custom-message', 'current']);
  assert.equal(result.estimatedTokens, 7);

  const largeRows = [
    rows[0],
    piMessage('old', null, 'user', 'OLD'),
    {
      type: 'custom_message', id: 'custom-1', parentId: 'old',
      timestamp: '2026-10-01T00:00:00.000Z', customType: 'wake-context',
      content: 'x'.repeat(80_000), display: false,
    },
    {
      type: 'custom_message', id: 'custom-2', parentId: 'custom-1',
      timestamp: '2026-10-01T00:00:00.000Z', customType: 'wake-context',
      content: 'y'.repeat(80_000), display: false,
    },
    piMessage('current', 'custom-2', 'assistant', [{ type: 'text', text: 'CURRENT' }]),
  ];
  const large = readSessionTail(writeRows(t, largeRows), 'pi');
  assert.equal(large.estimatedTokens, 20_002);
  assert.deepEqual(large.entries.map(row => row.id), ['custom-2', 'current']);
});

test('Pi tail applies native content replacements before tool pairing', t => {
  const toolCall = { type: 'toolCall', id: 'call', name: 'read', arguments: {} };
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('user', null, 'user', 'QUESTION'),
    piMessage('assistant', 'user', 'assistant', [toolCall]),
    {
      type: 'context_edit', id: 'context-edit', parentId: 'assistant',
      timestamp: '2026-10-01T00:00:03.000Z', targetId: 'assistant',
      replacement: { content: [toolCall] },
    },
    piMessage('result', 'context-edit', 'toolResult', [{ type: 'text', text: 'RESULT' }], { toolCallId: 'call' }),
  ];

  const result = readSessionTail(writeRows(t, rows), 'pi');
  assert.deepEqual(result.entries[1].message.content, [toolCall]);
  assert.equal(result.entries[2].type, 'context_edit');
  assert.equal(result.entries[3].message.toolCallId, 'call');
});

test('unknown rows before the selected Pi or Claude tail do not block reading', t => {
  const piRows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('old', null, 'user', 'OLD'),
    { type: 'unknown_future_row', id: 'unknown', parentId: 'old', data: 'UNRECOGNIZED' },
    piMessage('tail', 'unknown', 'user', 't'.repeat(80_004)),
  ];
  const claudeRows = [
    { type: 'user', uuid: 'old', parentUuid: null, message: { role: 'user', content: 'OLD' } },
    { type: 'unknown_future_row', uuid: 'unknown', parentUuid: 'old', data: 'UNRECOGNIZED' },
    { type: 'user', uuid: 'tail', parentUuid: 'unknown', message: { role: 'user', content: 't'.repeat(80_004) } },
  ];

  const piResult = readSessionTail(writeRows(t, piRows), 'pi');
  assert.ok(piResult.entries.some(row => row.id === 'tail'));
  assert.deepEqual(readSessionTail(writeRows(t, claudeRows), 'claude').entries.map(row => row.uuid), ['tail']);
});

test('Pi tail preserves context edits for native projection', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('user', null, 'user', 'KEEP-USER'),
    piMessage('failed-assistant', 'user', 'assistant', [
      { type: 'toolCall', id: 'unmatched-after-retry', name: 'Read', arguments: { path: 'a' } },
    ]),
    {
      type: 'context_edit', id: 'context-edit', parentId: 'failed-assistant',
      timestamp: '2026-10-01T00:00:03.000Z', targetId: 'failed-assistant', replacement: null,
    },
    piMessage('retry-assistant', 'context-edit', 'assistant', [{ type: 'text', text: 'RETRY' }]),
  ];

  const result = readSessionTail(writeRows(t, rows), 'pi');
  assert.deepEqual(result.entries.map(row => row.id), [
    'user', 'failed-assistant', 'context-edit', 'retry-assistant',
  ]);
});

test('Pi reader and writer match native same-cut compaction across approved row shapes', t => {
  const session = () => ({
    type: 'session', version: 3, id: 'pi-session',
    timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work',
  });
  const toolCall = { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'a' } };
  const cases = {
    'custom-message-and-null-context-edit': [
      session(),
      piMessage('u', null, 'user', 'QUESTION'),
      piMessage('failed', 'u', 'assistant', [{ type: 'text', text: 'FAILED' }]),
      { type: 'custom_message', id: 'custom', parentId: 'failed', customType: 'wake-context',
        timestamp: '2026-10-01T00:00:03.000Z', content: 'VISIBLE-CUSTOM', display: false },
      { type: 'context_edit', id: 'edit', parentId: 'custom', targetId: 'failed',
        timestamp: '2026-10-01T00:00:04.000Z', replacement: null },
      piMessage('retry', 'edit', 'assistant', [{ type: 'text', text: 'RETRY' }]),
    ],
    'replacement-context-edit-and-tool-result': [
      session(),
      piMessage('u', null, 'user', 'QUESTION'),
      piMessage('a', 'u', 'assistant', [toolCall]),
      { type: 'context_edit', id: 'edit', parentId: 'a', targetId: 'a',
        timestamp: '2026-10-01T00:00:03.000Z', replacement: { content: [toolCall] } },
      piMessage('result', 'edit', 'toolResult', [{ type: 'text', text: 'RESULT' }], { toolCallId: 'call' }),
    ],
    'system-message-and-model-change': [
      session(),
      piMessage('u', null, 'user', 'QUESTION'),
      { type: 'message', id: 'system', parentId: 'u', timestamp: '2026-10-01T00:00:02.000Z',
        message: { role: 'system', content: '', sections: [], toolsAdded: [], toolsRemoved: [] } },
      { type: 'model_change', id: 'model', parentId: 'system', timestamp: '2026-10-01T00:00:03.000Z',
        provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
      piMessage('a', 'model', 'assistant', [{ type: 'text', text: 'ANSWER' }]),
    ],
    'half-turn-tool-pair': [
      session(),
      piMessage('old', null, 'user', 'QUESTION'),
      piMessage('a', 'old', 'assistant', [
        { type: 'thinking', thinking: 'x'.repeat(80_004) },
        toolCall,
      ]),
      piMessage('result', 'a', 'toolResult', [{ type: 'text', text: 'RESULT' }], { toolCallId: 'call' }),
      piMessage('current', 'result', 'user', 'CURRENT'),
    ],
    'custom-before-first-ordinary-message': [
      session(),
      { type: 'custom_message', id: 'custom', parentId: null, customType: 'wake-context',
        timestamp: '2026-10-01T00:00:01.000Z', content: 'VISIBLE-CUSTOM', display: false },
      piMessage('current', 'custom', 'user', 'CURRENT'),
    ],
    'custom-token-budget': [
      session(),
      piMessage('old', null, 'user', 'OLD'),
      { type: 'custom_message', id: 'custom-1', parentId: 'old', customType: 'wake-context',
        timestamp: '2026-10-01T00:00:02.000Z', content: 'x'.repeat(80_000), display: false },
      { type: 'custom_message', id: 'custom-2', parentId: 'custom-1', customType: 'wake-context',
        timestamp: '2026-10-01T00:00:03.000Z', content: 'y'.repeat(80_000), display: false },
      piMessage('current', 'custom-2', 'assistant', [{ type: 'text', text: 'CURRENT' }]),
    ],
    'unknown-row-before-selected-tail': [
      session(),
      piMessage('old', null, 'user', 'OLD'),
      { type: 'unknown_future_row', id: 'unknown', parentId: 'old', data: 'UNRECOGNIZED' },
      piMessage('tail', 'unknown', 'user', 't'.repeat(80_004)),
    ],
    'short-post-compaction-tail': [
      session(),
      piMessage('old', null, 'user', 'OLD'),
      { type: 'compaction', id: 'compact', parentId: 'old', timestamp: '2026-10-01T00:00:02.000Z',
        summary: 'SUMMARY', firstKeptEntryId: 'old', tokensBefore: 20 },
      piMessage('current', 'compact', 'user', 'CURRENT'),
      piMessage('answer', 'current', 'assistant', [{ type: 'text', text: 'ANSWER' }]),
    ],
    'retained-older-compaction': [
      session(),
      piMessage('u1', null, 'user', 'FIRST-USER'),
      piMessage('a1', 'u1', 'assistant', 'FIRST-ANSWER'),
      { type: 'compaction', id: 'c1', parentId: 'a1', timestamp: '2026-10-01T00:00:03.000Z',
        summary: 'EARLIER-SUMMARY', firstKeptEntryId: 'u1', tokensBefore: 20 },
      piMessage('u2', 'c1', 'user', 'SECOND-USER'),
      { type: 'compaction', id: 'c2', parentId: 'u2', timestamp: '2026-10-01T00:00:05.000Z',
        summary: 'LATEST-SUMMARY', firstKeptEntryId: 'u1', tokensBefore: 30 },
      piMessage('a2', 'c2', 'assistant', 'SECOND-ANSWER'),
    ],
  };

  for (const [name, caseRows] of Object.entries(cases)) {
    const file = writeRows(t, caseRows);
    const result = piRoundTrip(path.join(path.dirname(file), name), file);
    assert.equal(result.match, true, `${name}: ${result.error}`);
    assert.equal(result.retainedRows, result.nativeExpectedRows, name);
    if (name === 'half-turn-tool-pair') {
      assert.deepEqual(result.nativeCutPoint, {
        firstKeptEntryId: 'a', firstKeptRole: 'assistant', isSplitTurn: true,
      });
    }
  }
});

test('Pi tail moves a cut at a tool result back to the preceding assistant call', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: '/work' },
    piMessage('one', null, 'user', 'a'.repeat(4_000)),
    piMessage('two', 'one', 'assistant', [
      { type: 'thinking', thinking: 'b'.repeat(4_000) },
      { type: 'toolCall', id: 'call-2', name: 'Read', arguments: { path: 'b' } },
    ]),
    piMessage('three', 'two', 'toolResult', [{ type: 'text', text: 'c'.repeat(80_000) }], { toolCallId: 'call-2' }),
    piMessage('four', 'three', 'user', 'd'.repeat(4_000)),
  ];
  const result = readSessionTail(writeRows(t, rows), 'pi');
  assert.deepEqual(result.entries.map(row => row.id), ['four']);
});

test('Claude tail uses preserved message ids, drops compact metadata, and keeps post-boundary rows', t => {
  const keptUser = {
    parentUuid: null, type: 'user', uuid: 'cu', isMeta: false,
    message: { role: 'user', content: 'CLAUDE-USER' },
  };
  const keptAssistantThinking = {
    parentUuid: 'cu', type: 'assistant', uuid: 'ca-1', isMeta: false,
    message: {
      id: 'message-1', role: 'assistant', content: [
        { type: 'thinking', thinking: 'CLAUDE-THINKING', signature: 'CLAUDE-SIGNATURE' },
      ],
    },
  };
  const keptAssistantTool = {
    parentUuid: 'ca-1', type: 'assistant', uuid: 'ca-2', isMeta: false,
    message: {
      id: 'message-1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a' } },
      ],
    },
  };
  const keptToolResult = {
    parentUuid: 'ca-2', type: 'user', uuid: 'cr', isMeta: false,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'RESULT' }] },
  };
  const boundary = {
    parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid: 'boundary',
    compactMetadata: {
      preservedMessages: { uuids: ['cu', 'ca-1', 'ca-2', 'cr', 'attachment'], allUuids: ['cu', 'ca-1', 'ca-2', 'cr', 'attachment'] },
      preservedSegment: { headUuid: 'cu', tailUuid: 'cr' },
    },
  };
  const rows = [
    { parentUuid: null, type: 'assistant', uuid: 'summarized', isMeta: false, message: { role: 'assistant', content: [{ type: 'text', text: 'OLD' }] } },
    keptUser,
    { parentUuid: 'cu', type: 'attachment', uuid: 'attachment', rendered: [{ content: 'META' }] },
    keptAssistantThinking,
    keptAssistantTool,
    keptToolResult,
    boundary,
    { parentUuid: 'cr', type: 'user', uuid: 'new-user', isMeta: false, message: { role: 'user', content: 'NEW-USER' } },
    { parentUuid: 'new-user', type: 'assistant', uuid: 'new-assistant', isMeta: false, message: { role: 'assistant', content: [{ type: 'text', text: 'NEW-ASSISTANT' }] } },
    { parentUuid: 'new-assistant', type: 'queue-operation', operation: 'enqueue' },
  ];
  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), ['cu', 'ca-1', 'ca-2', 'cr', 'new-user', 'new-assistant']);
  assert.deepEqual(result.entries[1].message.content, keptAssistantThinking.message.content);
  assert.deepEqual(result.entries[2].message.content, keptAssistantTool.message.content);
  assert.equal(result.entries.some(row => row.uuid === 'summarized'), false);
});

test('Claude tail selects the nearest deferred tool records required by retained references', t => {
  const rows = [
    { type: 'user', uuid: 'user', parentUuid: null,
      message: { role: 'user', content: 'SEARCH' } },
    { type: 'assistant', uuid: 'search', parentUuid: 'user',
      message: { id: 'search-message', role: 'assistant', content: [
        { type: 'tool_use', id: 'search-call', name: 'ToolSearch', input: {} },
      ] } },
    { type: 'user', uuid: 'result', parentUuid: 'search',
      message: { role: 'user', content: [{
        type: 'tool_result', tool_use_id: 'search-call', content: [
          { type: 'tool_reference', tool_name: 'ToolA' },
          { type: 'tool_reference', tool_name: 'ToolB' },
          { type: 'tool_reference', tool_name: 'ToolC' },
          { type: 'tool_reference', tool_name: 'MissingTool' },
        ],
      }] } },
    { type: 'attachment', uuid: 'old-a', parentUuid: 'result',
      attachment: { type: 'deferred_tools_record', entries: [{ name: 'ToolA' }] } },
    { type: 'attachment', uuid: 'empty', parentUuid: 'old-a',
      attachment: { type: 'deferred_tools_record', entries: [], toolInputCopies: {} } },
    { type: 'attachment', uuid: 'shared', parentUuid: 'empty',
      attachment: { type: 'deferred_tools_record', entries: [
        { name: 'ToolA', description: 'x'.repeat(80_000) }, { name: 'ToolB' },
      ] } },
    { type: 'attachment', uuid: 'delta', parentUuid: 'shared',
      attachment: { type: 'deferred_tools_delta', addedNames: ['ToolC'] } },
    { type: 'attachment', uuid: 'record-c', parentUuid: 'delta',
      attachment: { type: 'deferred_tools_record', entries: [{ name: 'ToolC' }] } },
    { type: 'assistant', uuid: 'answer', parentUuid: 'record-c',
      message: { id: 'answer-message', role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');

  assert.deepEqual(result.deferredToolRecords.map(row => row.uuid), ['shared', 'record-c']);
  assert.equal(result.estimatedTokens, 6);
  assert.deepEqual(result.entries.map(row => row.uuid), ['user', 'search', 'result', 'answer']);
});

test('Claude tail finds a reused deferred tool record before the retained cut', t => {
  const rows = [
    { type: 'user', uuid: 'first-user', parentUuid: null,
      message: { role: 'user', content: 'FIRST SEARCH' } },
    { type: 'assistant', uuid: 'first-search', parentUuid: 'first-user',
      message: { id: 'first-search-message', role: 'assistant', content: [
        { type: 'tool_use', id: 'first-search-call', name: 'ToolSearch', input: {} },
      ] } },
    { type: 'user', uuid: 'first-result', parentUuid: 'first-search',
      message: { role: 'user', content: [{
        type: 'tool_result', tool_use_id: 'first-search-call', content: [
          { type: 'tool_reference', tool_name: 'CronList' },
        ],
      }] } },
    { type: 'attachment', uuid: 'only-record', parentUuid: 'first-result',
      attachment: { type: 'deferred_tools_record', entries: [{ name: 'CronList' }] } },
    { type: 'user', uuid: 'filler', parentUuid: 'only-record',
      message: { role: 'user', content: 'x'.repeat(88_000) } },
    { type: 'user', uuid: 'second-user', parentUuid: 'filler',
      message: { role: 'user', content: 'SECOND SEARCH' } },
    { type: 'assistant', uuid: 'second-search', parentUuid: 'second-user',
      message: { id: 'second-search-message', role: 'assistant', content: [
        { type: 'tool_use', id: 'second-search-call', name: 'ToolSearch', input: {} },
      ] } },
    { type: 'user', uuid: 'second-result', parentUuid: 'second-search',
      message: { role: 'user', content: [{
        type: 'tool_result', tool_use_id: 'second-search-call', content: [
          { type: 'tool_reference', tool_name: 'CronList' },
        ],
      }] } },
    { type: 'assistant', uuid: 'answer', parentUuid: 'second-result',
      message: { id: 'answer-message', role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');

  assert.equal(result.entries.some(row => row.uuid === 'first-result'), false);
  assert.equal(result.entries.some(row => row.uuid === 'second-result'), true);
  assert.deepEqual(result.deferredToolRecords.map(row => row.uuid), ['only-record']);
});

test('Claude tail keeps the native empty result when a compact-only session has no last prompt', t => {
  const rows = [
    { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null,
      compactMetadata: { trigger: 'manual' } },
    { type: 'user', uuid: 'summary', parentUuid: 'boundary', isCompactSummary: true,
      isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'SUMMARY' } },
    { type: 'atis-latch' },
    { type: 'mode' },
    { type: 'cost-state' },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');

  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.deferredToolRecords, []);

  const root = rootFor(t);
  const forged = toClaudeCodeSession(
    [],
    {
      cwd: path.join(root, 'work'), claudeHome: path.join(root, 'claude-home'),
      summary: 'SUMMARY', keepFromIndex: 0, sessionTail: result,
    },
  );
  assert.deepEqual(readSessionTail(forged.path, 'claude').entries, []);
});

test('Claude tail recognizes a stop-hook summary as an ignorable system row', t => {
  const rows = [
    { type: 'user', uuid: 'user', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'KEEP-USER' } },
    { type: 'assistant', uuid: 'assistant', parentUuid: 'user', isMeta: false,
      message: { id: 'assistant-message', role: 'assistant', content: [{ type: 'text', text: 'KEEP-ASSISTANT' }] } },
    { type: 'system', subtype: 'stop_hook_summary', uuid: 'stop-hook', parentUuid: 'assistant',
      hookCount: 1, hookInfos: [], hookErrors: [], preventedContinuation: false },
    { type: 'last-prompt', lastPrompt: 'KEEP-ASSISTANT', leafUuid: 'stop-hook',
      timestamp: '2026-10-01T00:00:04.000Z' },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), ['user', 'assistant']);
});

test('Claude tail skips API-retry and unknown system rows like the conversation without them', t => {
  const conversation = [
    { type: 'user', uuid: 'user', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'KEEP-USER' } },
    { type: 'assistant', uuid: 'assistant', parentUuid: 'retry', isMeta: false,
      message: { id: 'assistant-message', role: 'assistant', content: [{ type: 'text', text: 'KEEP-ASSISTANT' }] } },
    { type: 'user', uuid: 'follow-up', parentUuid: 'novel-notice', isMeta: false,
      message: { role: 'user', content: 'KEEP-FOLLOW-UP' } },
  ];
  const withNotices = [
    conversation[0],
    { type: 'system', subtype: 'api_error', level: 'error', uuid: 'retry', parentUuid: 'user',
      isSidechain: false, error: { status: 529 }, retryInMs: 500, retryAttempt: 1, maxRetries: 10 },
    conversation[1],
    { type: 'system', subtype: 'mou517_unseen_notice', uuid: 'novel-notice', parentUuid: 'assistant',
      isSidechain: false, content: 'NOTICE' },
    conversation[2],
  ];
  const withoutNotices = [
    conversation[0],
    { ...conversation[1], parentUuid: 'user' },
    { ...conversation[2], parentUuid: 'assistant' },
  ];

  const tail = readSessionTail(writeRows(t, withNotices), 'claude');
  assert.deepEqual(tail.entries.map(row => row.uuid), ['user', 'assistant', 'follow-up']);
  const plain = readSessionTail(writeRows(t, withoutNotices), 'claude');
  assert.deepEqual(tail.entries.map(row => row.message), plain.entries.map(row => row.message));
});

test('Claude tail still rejects a row type it does not know', t => {
  const rows = [
    { type: 'user', uuid: 'user', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'KEEP-USER' } },
    { type: 'mou517-unknown-row', uuid: 'odd', parentUuid: 'user' },
    { type: 'assistant', uuid: 'assistant', parentUuid: 'odd', isMeta: false,
      message: { id: 'assistant-message', role: 'assistant', content: [{ type: 'text', text: 'KEEP-ASSISTANT' }] } },
  ];

  assert.throws(() => readSessionTail(writeRows(t, rows), 'claude'), {
    code: 'session_tail_unavailable',
    message: 'Claude active chain has unsupported row type: mou517-unknown-row',
  });
});

test('Claude tail follows the appended last-prompt, not its timestamp', t => {
  const rows = [
    { type: 'user', uuid: 'root', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'ROOT' } },
    { type: 'assistant', uuid: 'root-answer', parentUuid: 'root', isMeta: false,
      message: { id: 'root-message', role: 'assistant', content: [{ type: 'text', text: 'ROOT-ANSWER' }] } },
    { type: 'last-prompt', lastPrompt: 'ROOT', leafUuid: 'root-answer',
      timestamp: '2026-10-01T00:00:10.000Z' },
    { type: 'user', uuid: 'current', parentUuid: 'root-answer', isMeta: false,
      message: { role: 'user', content: 'CURRENT' } },
    { type: 'assistant', uuid: 'current-answer', parentUuid: 'current', isMeta: false,
      message: { id: 'current-message', role: 'assistant', content: [{ type: 'text', text: 'CURRENT-ANSWER' }] } },
    { type: 'last-prompt', lastPrompt: 'CURRENT', leafUuid: 'current-answer',
      timestamp: '2026-10-01T00:00:09.000Z' },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), [
    'root', 'root-answer', 'current', 'current-answer',
  ]);
});

test('Claude tail follows the latest parentUuid branch without compaction', t => {
  const rows = [
    { type: 'user', uuid: 'root', parentUuid: null, isMeta: false, message: { role: 'user', content: 'ROOT' } },
    { type: 'assistant', uuid: 'abandoned', parentUuid: 'root', isMeta: false, message: { id: 'old', role: 'assistant', content: [{ type: 'text', text: 'OLD' }] } },
    { type: 'user', uuid: 'current', parentUuid: 'root', isMeta: false, message: { role: 'user', content: 'CURRENT' } },
    { type: 'assistant', uuid: 'current-answer', parentUuid: 'current', isMeta: false, message: { id: 'new', role: 'assistant', content: [{ type: 'text', text: 'NEW' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), ['root', 'current', 'current-answer']);
});

test('Claude tail can keep every visible message after an exact fork boundary', t => {
  const rows = [
    { type: 'user', uuid: 'before', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'BEFORE-FORK' } },
    { type: 'assistant', uuid: 'boundary', parentUuid: 'before', isMeta: false,
      message: { id: 'boundary-message', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
    { type: 'user', uuid: 'after-user', parentUuid: 'boundary', isMeta: false,
      message: { role: 'user', content: 'AFTER-USER' } },
    { type: 'assistant', uuid: 'after-answer', parentUuid: 'after-user', isMeta: false,
      message: { id: 'after-message', role: 'assistant', content: [{ type: 'text', text: 'AFTER-ANSWER' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude', { afterEntryId: 'boundary' });

  assert.deepEqual(result.entries.map(row => row.uuid), ['after-user', 'after-answer']);
  assert.deepEqual(result.sourceEntries.map(row => row.uuid), ['after-user', 'after-answer']);
  assert.equal(JSON.stringify(result).includes('BEFORE-FORK'), false);
});

test('Claude tail rejects a fork boundary outside the active branch and compaction after it', t => {
  const branched = [
    { type: 'user', uuid: 'root', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'ROOT' } },
    { type: 'assistant', uuid: 'abandoned', parentUuid: 'root', isMeta: false,
      message: { id: 'old', role: 'assistant', content: [{ type: 'text', text: 'OLD' }] } },
    { type: 'assistant', uuid: 'active', parentUuid: 'root', isMeta: false,
      message: { id: 'new', role: 'assistant', content: [{ type: 'text', text: 'ACTIVE' }] } },
  ];
  assert.throws(
    () => readSessionTail(writeRows(t, branched), 'claude', { afterEntryId: 'abandoned' }),
    error => error.code === 'session_tail_unavailable' && /active path/.test(error.message),
  );

  const compacted = [
    { type: 'user', uuid: 'root', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'ROOT' } },
    { type: 'assistant', uuid: 'boundary', parentUuid: 'root', isMeta: false,
      message: { id: 'old-answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'compact', parentUuid: null,
      compactMetadata: { preservedMessages: { uuids: ['root', 'boundary'] } } },
    { type: 'user', uuid: 'summary', parentUuid: 'compact', isMeta: false,
      isCompactSummary: true, message: { role: 'user', content: 'SUMMARY' } },
    { type: 'user', uuid: 'current', parentUuid: 'summary', isMeta: false,
      message: { role: 'user', content: 'CURRENT' } },
  ];
  assert.throws(
    () => readSessionTail(writeRows(t, compacted), 'claude', { afterEntryId: 'boundary' }),
    error => error.code === 'session_tail_unavailable' && /compacted/.test(error.message),
  );
});

test('Claude tail follows the latest branch after a compact boundary', t => {
  const preserved = [
    { type: 'user', uuid: 'kept-user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'KEPT' } },
    { type: 'assistant', uuid: 'kept-answer', parentUuid: 'kept-user', isMeta: false, message: { id: 'kept', role: 'assistant', content: [{ type: 'text', text: 'KEPT-ANSWER' }] } },
  ];
  const boundary = {
    type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null,
    compactMetadata: { preservedMessages: { uuids: ['kept-user', 'kept-answer'] } },
  };
  const rows = [
    ...preserved,
    boundary,
    { type: 'assistant', uuid: 'abandoned-after', parentUuid: 'kept-user', isMeta: false, message: { id: 'old-after', role: 'assistant', content: [{ type: 'text', text: 'OLD-AFTER' }] } },
    { type: 'user', uuid: 'current-after', parentUuid: 'kept-answer', isMeta: false, message: { role: 'user', content: 'CURRENT-AFTER' } },
    { type: 'assistant', uuid: 'current-after-answer', parentUuid: 'current-after', isMeta: false, message: { id: 'new-after', role: 'assistant', content: [{ type: 'text', text: 'NEW-AFTER' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), [
    'kept-user', 'kept-answer', 'current-after', 'current-after-answer',
  ]);
});

test('Claude tail follows a preserved segment when preserved message ids are absent', t => {
  const rows = [
    { type: 'user', uuid: 'segment-user', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'SEGMENT-USER' } },
    { type: 'attachment', uuid: 'segment-attachment', parentUuid: 'segment-user',
      rendered: [{ content: 'NOT-A-MESSAGE' }] },
    { type: 'assistant', uuid: 'segment-assistant', parentUuid: 'segment-attachment', isMeta: false,
      message: { id: 'segment-answer', role: 'assistant', content: [{ type: 'text', text: 'SEGMENT-ANSWER' }] } },
    { type: 'user', uuid: 'segment-result', parentUuid: 'segment-assistant', isMeta: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'segment-tool', content: 'RESULT' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'segment-boundary', parentUuid: null,
      compactMetadata: { preservedSegment: { headUuid: 'segment-user', tailUuid: 'segment-result' } } },
    { type: 'user', uuid: 'segment-summary', parentUuid: 'segment-boundary', isMeta: false,
      isCompactSummary: true, message: { role: 'user', content: 'SUMMARY' } },
    { type: 'user', uuid: 'segment-current', parentUuid: 'segment-summary', isMeta: false,
      message: { role: 'user', content: 'CURRENT' } },
    { type: 'assistant', uuid: 'segment-final', parentUuid: 'segment-current', isMeta: false,
      message: { id: 'segment-final-answer', role: 'assistant', content: [{ type: 'text', text: 'FINAL' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), [
    'segment-user', 'segment-assistant', 'segment-result', 'segment-current', 'segment-final',
  ]);
});

test('Claude tail ignores a compact boundary from an abandoned branch', t => {
  const rows = [
    { type: 'user', uuid: 'root', parentUuid: null, isMeta: false, message: { role: 'user', content: 'ROOT' } },
    { type: 'assistant', uuid: 'abandoned', parentUuid: 'root', isMeta: false, message: { id: 'old', role: 'assistant', content: [{ type: 'text', text: 'OLD' }] } },
    {
      type: 'system', subtype: 'compact_boundary', uuid: 'other-boundary', parentUuid: null,
      logicalParentUuid: 'abandoned',
      compactMetadata: { preservedMessages: { uuids: ['abandoned'] } },
    },
    { type: 'user', uuid: 'other-summary', parentUuid: 'other-boundary', isMeta: false, isCompactSummary: true, message: { role: 'user', content: 'SUMMARY' } },
    { type: 'user', uuid: 'current', parentUuid: 'root', isMeta: false, message: { role: 'user', content: 'CURRENT' } },
    { type: 'assistant', uuid: 'current-answer', parentUuid: 'current', isMeta: false, message: { id: 'new', role: 'assistant', content: [{ type: 'text', text: 'NEW' }] } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), ['root', 'current', 'current-answer']);
});

test('session tails use native Pi selection for a tool-result-only tail', t => {
  const piRows = [
    { type: 'session', version: 3, id: 'pi-session' },
    piMessage('orphan-result', null, 'toolResult', [{ type: 'text', text: 'RESULT' }]),
  ];
  const claudeRows = [
    { type: 'user', uuid: 'orphan-result', parentUuid: null, isMeta: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'missing', content: 'RESULT' }] } },
  ];

  assert.deepEqual(readSessionTail(writeRows(t, piRows), 'pi').entries.map(row => row.id), [
    'orphan-result',
  ]);
  assert.throws(() => readSessionTail(writeRows(t, claudeRows), 'claude'), {
    code: 'session_tail_unavailable',
    message: 'claude session tail has no legal message start',
  });
});

test('Pi tail leaves tool-pair validation to native Pi', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session' },
    piMessage('user', null, 'user', 'QUESTION'),
    piMessage('assistant', 'user', 'assistant', [
      { type: 'toolCall', id: 'tool-a', name: 'read', arguments: {} },
    ]),
  ];

  assert.deepEqual(readSessionTail(writeRows(t, rows), 'pi').entries.map(row => row.id), [
    'user', 'assistant',
  ]);
});

test('Pi tail preserves unknown active rows for native Pi', t => {
  const rows = [
    { type: 'session', version: 3, id: 'pi-session' },
    piMessage('user', null, 'user', 'QUESTION'),
    { type: 'unknown_future_row', id: 'future', parentId: 'user', data: 'UNRECOGNIZED' },
  ];

  assert.deepEqual(readSessionTail(writeRows(t, rows), 'pi').entries.map(row => row.id), [
    'user', 'future',
  ]);
});

test('session tail read rejects a missing file and a malformed line', t => {
  const root = rootFor(t);
  assert.throws(() => readSessionTail(path.join(root, 'missing.jsonl'), 'claude'), {
    code: 'session_tail_unavailable',
  });
  const file = path.join(root, 'broken.jsonl');
  fs.writeFileSync(file, '{"type":"user"}\nnot json\n');
  assert.throws(() => readSessionTail(file, 'claude'), {
    code: 'session_tail_unavailable',
  });
});

test('Claude tail moves a cut at a split assistant message back to its first row', t => {
  const rows = [
    { type: 'user', uuid: 'old-user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'a'.repeat(4_000) } },
    { type: 'assistant', uuid: 'assistant-1', parentUuid: 'old-user', isMeta: false, message: { id: 'same', role: 'assistant', content: [{ type: 'text', text: 'b'.repeat(4_000) }] } },
    { type: 'assistant', uuid: 'assistant-2', parentUuid: 'assistant-1', isMeta: false, message: { id: 'same', role: 'assistant', content: [{ type: 'text', text: 'c'.repeat(80_000) }] } },
    { type: 'user', uuid: 'last-user', parentUuid: 'assistant-2', isMeta: false, message: { role: 'user', content: 'd'.repeat(4_000) } },
  ];
  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), ['assistant-1', 'assistant-2', 'last-user']);
});

test('Claude tail moves a cut at a tool result back to the preceding assistant call', t => {
  const rows = [
    { type: 'user', uuid: 'old-user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'a'.repeat(4_000) } },
    { type: 'assistant', uuid: 'assistant', parentUuid: 'old-user', isMeta: false, message: { id: 'call', role: 'assistant', content: [{ type: 'tool_use', id: 'tool', name: 'Read', input: { path: 'a' } }] } },
    { type: 'user', uuid: 'tool-result', parentUuid: 'assistant', isMeta: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'b'.repeat(80_000) }] } },
    { type: 'user', uuid: 'last-user', parentUuid: 'tool-result', isMeta: false, message: { role: 'user', content: 'c'.repeat(4_000) } },
  ];
  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), ['assistant', 'tool-result', 'last-user']);
});

test('Claude tail keeps multiple parallel tool results stored in one user row', t => {
  const rows = [
    { type: 'user', uuid: 'user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'USER' } },
    { type: 'assistant', uuid: 'assistant-a', parentUuid: 'user', isMeta: false, message: {
      id: 'parallel', role: 'assistant', content: [{ type: 'tool_use', id: 'tool-a', name: 'Read', input: {} }],
    } },
    { type: 'assistant', uuid: 'assistant-b', parentUuid: 'assistant-a', isMeta: false, message: {
      id: 'parallel', role: 'assistant', content: [{ type: 'tool_use', id: 'tool-b', name: 'Read', input: {} }],
    } },
    { type: 'user', uuid: 'tool-results', parentUuid: 'assistant-b', isMeta: false, message: {
      role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tool-a', content: 'A' },
        { type: 'tool_result', tool_use_id: 'tool-b', content: 'B' },
      ],
    } },
    { type: 'assistant', uuid: 'answer', parentUuid: 'tool-results', isMeta: false, message: {
      id: 'answer', role: 'assistant', content: [{ type: 'text', text: 'ANSWER' }],
    } },
  ];

  const result = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(result.entries.map(row => row.uuid), [
    'user', 'assistant-a', 'assistant-b', 'tool-results', 'answer',
  ]);
});

test('Claude tail keeps the main chain when last-prompt names a parallel sibling result', t => {
  const call = (name, parentUuid) => ({ type: 'assistant', uuid: `call-${name}`, parentUuid, isMeta: false, message: {
    id: 'parallel', role: 'assistant', content: [{ type: 'tool_use', id: `tool-${name}`, name: 'Bash', input: {} }],
  } });
  const result = name => ({ type: 'user', uuid: `result-${name}`, parentUuid: `call-${name}`, isMeta: false, message: {
    role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${name}`, content: name.toUpperCase() }],
  } });
  const rows = [
    { type: 'user', uuid: 'user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'USER' } },
    call('a', 'user'), call('b', 'call-a'), call('c', 'call-b'), call('d', 'call-c'),
    result('a'), result('b'),
    { type: 'last-prompt', lastPrompt: 'USER', leafUuid: 'result-b' },
    result('c'), result('d'),
    { type: 'assistant', uuid: 'answer', parentUuid: 'result-d', isMeta: false, message: {
      id: 'answer', role: 'assistant', content: [{ type: 'text', text: 'ANSWER' }],
    } },
  ];

  const tail = readSessionTail(writeRows(t, rows), 'claude');
  assert.deepEqual(tail.entries.map(row => row.uuid), [
    'user', 'call-a', 'call-b', 'call-c', 'call-d',
    'result-a', 'result-b', 'result-c', 'result-d', 'answer',
  ]);
});

test('Pi reader matches the final request from a real CLI branch recording', t => {
  const result = readSessionTail(fixture('pi-branch.jsonl'), 'pi');
  const recorded = fs.readFileSync(fixture('pi-branch-upstream.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)).at(-1);
  const expected = recorded.body.messages
    .filter(message => message.role !== 'system')
    .map(message => messageSignature(message));

  assert.deepEqual(
    result.entries.slice(0, -1).map(row => messageSignature(row.message)),
    expected,
  );
  assert.equal(result.entries.some(row => JSON.stringify(row).includes('BRANCH-OLD')), false);
});

test('Pi reader follows direct and post-compaction recordings from the real CLI', t => {
  const direct = readSessionTail(fixture('pi-direct.jsonl'), 'pi');
  assert.deepEqual(direct.entries.map(row => row.id), [
    '06db7082', '9232cda3', '24a5755f', '61ed1f13', 'e3d45a94', 'dd27cf10',
  ]);
  assert.deepEqual(direct.entries[2].message, JSON.parse(
    fs.readFileSync(fixture('pi-direct.jsonl'), 'utf8').trim().split('\n')[6],
  ).message);

  const compacted = readSessionTail(fixture('pi-compaction.jsonl'), 'pi');
  assert.deepEqual(compacted.entries.map(row => row.id), [
    '06db7082', '9232cda3', '24a5755f', '61ed1f13', 'e3d45a94', 'dd27cf10',
    'a1c78173', '70937ad9', '501087b2',
  ]);
  assert.equal(compacted.entries.some(row => row.type === 'compaction'), false);
  assert.equal(compacted.entries.some(row => row.message?.role === 'system'), false);
});

test('Pi reader matches complete messages from three real CLI request recordings', t => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  for (const [name, caseRecording] of Object.entries(recording.pi.cases)) {
    const inputResult = readSessionTail(path.join(root, caseRecording.input), 'pi');
    const inputExpected = beforeProbe(
      normalizePiMessages(caseRecording.request.messages),
      caseRecording.probe,
    );
    assert.deepEqual(
      normalizePiMessages(inputResult.entries
        .filter(row => row.type === 'message')
        .map(row => row.message)),
      inputExpected,
      `${name} uses the pre-probe input snapshot`,
    );

    const result = readSessionTail(path.join(root, caseRecording.session), 'pi');
    const messageEntries = result.entries.filter(row => row.type === 'message');
    assert.equal(messageEntries.at(-1).message.role, 'assistant', `${name} must end at the recorded probe response`);
    const actual = normalizePiMessages(messageEntries.slice(0, -1).map(row => row.message));
    const expected = normalizePiMessages(caseRecording.request.messages);
    assert.deepEqual(actual, expected, name);
  }
});

test('Claude reader matches complete visible messages from real CLI request recordings', t => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  for (const [name, caseRecording] of Object.entries(recording.claude.cases)) {
    const sessionPath = path.join(root, caseRecording.session);
    const result = readSessionTail(sessionPath, 'claude');
    if (caseRecording.sourceOnly) {
      assert.equal(caseRecording.request, null, `${name} has no provider request during /compact`);
      continue;
    }
    const inputPath = path.join(root, caseRecording.input);
    const inputRows = fs.readFileSync(inputPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    if (inputRows.some(row => row.type === 'last-prompt')) {
      assert.ok(inputRows.some(row => typeof row.timestamp === 'string'), `${name} keeps row timestamps`);
    }
    const comparisonRequest = caseRecording.roundTripRequest || caseRecording.request;
    const comparisonProbe = caseRecording.roundTripProbe || caseRecording.probe;
    const comparisonSummaries = [
      ...fixtureSummaryMessages(inputPath),
      ...(caseRecording.roundTripSummary ? [caseRecording.roundTripSummary] : []),
    ];
    const inputExpected = beforeProbe(normalizeClaudeRequestMessages(
      comparisonRequest.messages,
      comparisonSummaries,
      persistedClaudeNoResponseCount(inputPath, caseRecording.probe),
    ), comparisonProbe);
    if (caseRecording.deferredToolRecords) {
      for (const message of inputExpected) {
        message.content = message.content.filter(block => (
          block?.type !== 'text' || block.text !== 'Tool loaded.'
        ));
      }
    }
    if (inputExpected.length === 0) {
      if (inputRows.length > 0) {
        assert.deepEqual(readSessionTail(inputPath, 'claude').entries, [], `${name} has no pre-probe visible history`);
      }
      continue;
    }
    const inputResult = readSessionTail(inputPath, 'claude');
    const inputActual = dropClaudeThinkingNotSent(
      normalizeClaudeReaderMessages(inputResult.entries),
      inputExpected,
    );
    assert.deepEqual(
      inputActual,
      inputExpected,
      `${name} uses the pre-probe input snapshot`,
    );

    if (caseRecording.roundTripRequest) continue;

    assert.equal(result.entries.at(-1).message.role, 'assistant', `${name} must end at the recorded probe response`);
    const expected = normalizeClaudeRequestMessages(
      caseRecording.request.messages,
      fixtureSummaryMessages(sessionPath),
      persistedClaudeNoResponseCount(sessionPath, caseRecording.probe),
    );
    const trailingRows = caseRecording.trailingRows ?? 1;
    const actual = dropClaudeThinkingNotSent(
      normalizeClaudeReaderMessages(result.entries.slice(0, -trailingRows)),
      expected,
    );
    assert.deepEqual(actual, expected, name);
  }
});

test('canonical Claude deferred-tool recordings keep references through a real resumed round trip', t => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const roundTripRoot = rootFor(t);
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  const cases = Object.entries(recording.claude.cases)
    .filter(([, value]) => value.deferredToolRecords);
  assert.deepEqual(cases.map(([name]) => name), [
    's9-deferred-one', 's10-deferred-two-after-cut', 's11-deferred-reused-before-cut',
  ]);

  for (const [name, recorded] of cases) {
    const tail = readSessionTail(path.join(root, recorded.input), 'claude');
    const names = new Set(recorded.deferredToolRecords.names);
    assert.equal(tail.deferredToolRecords.length, recorded.deferredToolRecords.count, name);
    assert.deepEqual(
      new Set(tail.deferredToolRecords.flatMap(row => row.attachment.entries.map(entry => entry.name))),
      names,
      name,
    );
    const retainedExchange = deferredToolExchange(tail.entries.map(row => row.message), names);
    const nativeExchange = deferredToolExchange(recorded.request.messages, names)
      .slice(-retainedExchange.length);
    const forgedExchange = deferredToolExchange(recorded.roundTripRequest.messages, names);
    assert.equal(forgedExchange.length, retainedExchange.length, `${name} retained exchange length`);
    assert.deepEqual(forgedExchange, nativeExchange, `${name} old/new resume exchange`);
    const native = JSON.stringify(nativeExchange);
    const forged = JSON.stringify(forgedExchange);
    const references = (native.match(/"type":"tool_reference"/g) || []).length;
    assert.ok(references > 0, `${name} has tool references`);
    assert.equal((forged.match(/"type":"tool_reference"/g) || []).length, references, name);
    assert.equal(native.includes('[Tool references removed - tools no longer available]'), false, name);
    assert.equal(forged.includes('[Tool references removed - tools no longer available]'), false, name);

    const written = toClaudeCodeSession(
      [],
      {
        cwd: path.join(roundTripRoot, 'work'),
        claudeHome: path.join(roundTripRoot, name),
        summary: `ROUNDTRIP-${name}`, keepFromIndex: 0,
        tokensBefore: tail.estimatedTokens, sessionTail: tail,
      },
    );
    const writtenRows = fs.readFileSync(written.path, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(writtenRows.at(-1).attachment?.type, 'deferred_tools_record', name);
    const reread = readSessionTail(written.path, 'claude');
    assert.equal(reread.entries.length, tail.entries.length, `${name} read/write/read count`);
    assert.deepEqual(reread.entries.map(row => row.uuid), tail.entries.map(row => row.uuid), name);
  }
});

test('canonical Claude queued-after-last-prompt recording uses the descendant endpoint', () => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  const recorded = recording.claude.cases['s2e-lastprompt-descendant'];
  assert.ok(recorded);
  const inputPath = path.join(root, recorded.input);
  const rows = fs.readFileSync(inputPath, 'utf8').trim().split('\n').map(JSON.parse);
  const lastPromptIndex = rows.findIndex(row => row.type === 'last-prompt');
  const queuedIndex = rows.findIndex(row => JSON.stringify(row).includes('CONTROLLED-QUEUED-AFTER-LEAF'));
  const answerIndex = rows.findIndex(row => JSON.stringify(row).includes('CONTROLLED-LATER-ANSWER'));
  const costStateIndex = rows.findIndex(row => row.type === 'cost-state');
  assert.ok(lastPromptIndex >= 0 && queuedIndex > lastPromptIndex && answerIndex > queuedIndex
    && costStateIndex > answerIndex);

  const serialized = JSON.stringify(readSessionTail(inputPath, 'claude').entries);
  assert.ok(serialized.includes('CONTROLLED-QUEUED-AFTER-LEAF'));
  assert.ok(serialized.includes('CONTROLLED-LATER-ANSWER'));
});

test('canonical Claude persisted synthetic recording keeps the interrupted users separate', () => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  const recorded = recording.claude.cases['s2f-persisted-synthetic'];
  assert.ok(recorded);
  const inputPath = path.join(root, recorded.input);
  const result = readSessionTail(inputPath, 'claude');
  const selected = result.entries.filter(row => {
    const serialized = JSON.stringify(row.message?.content);
    return serialized.includes('[Request interrupted by user]')
      || serialized.includes('No response requested.')
      || serialized.includes('CONTROLLED-NEXT-USER');
  });
  assert.deepEqual(selected.map(row => row.message.role), ['user', 'assistant', 'user']);
  assert.equal(selected[1].message.model, '<synthetic>');
});

test('canonical Claude parallel recordings preserve source-order calls and physical result order', () => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  const cases = Object.entries(recording.claude.cases)
    .filter(([, value]) => value.expectedToolResultOrder);
  assert.equal(cases.length, 4);

  for (const [name, caseRecording] of cases) {
    const result = readSessionTail(path.join(root, caseRecording.session), 'claude');
    const calls = result.entries.flatMap(row => messageBlocks(row.message?.content))
      .filter(block => block?.type === 'tool_use');
    const toolResults = result.entries.flatMap(row => messageBlocks(row.message?.content))
      .filter(block => block?.type === 'tool_result');
    assert.equal(calls.map(call => call.id.at(-1)).join(''), 'ab', `${name} calls`);
    assert.equal(
      toolResults.map(toolResult => toolResult.tool_use_id.at(-1)).join(''),
      caseRecording.expectedToolResultOrder,
      `${name} results`,
    );
  }
});

test('canonical Claude recordings retain the real Stop hook row for reader coverage', () => {
  const root = path.join(__dirname, 'fixtures', 'session-tail', 'recorded');
  const recording = JSON.parse(fs.readFileSync(path.join(root, 'recordings.json'), 'utf8'));
  const stopHook = recording.claude.cases['s8-stop-hook'];
  assert.ok(stopHook);
  const rows = fs.readFileSync(path.join(root, stopHook.session), 'utf8')
    .trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(rows.some(row => row.type === 'system' && row.subtype === 'stop_hook_summary'));
  assert.ok(rows.some(row => row.type === 'last-prompt'));
});
