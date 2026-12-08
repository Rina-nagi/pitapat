'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { AgentManager } = require('../src/lib/agent-manager');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const CompanionActive = require('../src/lib/companion-active');
const CompanionCarry = require('../src/lib/companion-carry');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');
const { readLatestHandoff } = require('../src/lib/session-handoff');
const estimateMessageTokens = require('../kit/import/estimateMessageTokens');
const findPiSessionFile = require('../src/lib/pi-session-file');
const { until, rig, texts, notice, relayEnd, seedTarget, recordedSource } = require('./fixtures/companion-carry-rig.cjs');

test('switch with handoff carries every later original in order, keeps old target bytes and sends the current line once', async t => {
  const h = await rig(t), old = seedTarget(h, 'b', 'B previous session');
  recordedSource(h, 'a');
  h.record('a', 'user', 'before summary', '2026-01-01T00:00:00Z');
  h.handoff('a', 'handoff.md', 'LATEST-SUMMARY', '2026-01-02T00:00:00Z');
  h.record('a', 'user', 'question', '2026-01-03T00:00:00Z');
  h.record('a', 'assistant', 'answer', '2026-01-03T00:00:01Z');
  await h.complete('b', 'CURRENT-B');
  assert.deepEqual(texts(h.context()), ['LATEST-SUMMARY', 'question', 'answer']);
  assert.deepEqual(h.context().map(row => row.role), ['compactionSummary', 'user', 'assistant']);
  assert.equal(h.prompts.filter(item => item.text === 'CURRENT-B').length, 1);
  assert.notEqual(h.manager.runtime('b').localSessionId, old.localSessionId);
  assert.ok(h.manager.runtime('b').listSessions().sessions.some(row => row.localSessionId === old.localSessionId));
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  assert.equal(notice(h), '已携带此前的对话消息，从「A」接力到「B」。');
  assert.equal(relayEnd(h).count, 2);
  const archive = h.ctx.conversationArchive.sourceFor(h.manager.get('b'));
  assert.ok(archive.some(row => row.content === 'CURRENT-B'), 'positive control: real speech is archived');
  assert.equal(archive.some(row => row.content === notice(h)), false);
});

test('handoff and overflowing originals retain the latest fitting segment and explain the omitted earlier part', async t => {
  const h = await rig(t, { size: 100 });
  h.handoff('a', 'handoff.md', 'SUMMARY', '2026-01-02T00:00:00Z');
  for (let index = 0; index < 12; index++) h.record('a', index % 2 ? 'assistant' : 'user', `${index}:` + '中'.repeat(20));
  await h.complete('b', 'small target');
  const context = texts(h.context());
  assert.equal(context[0], 'SUMMARY');
  assert.ok(context.length > 1 && context.length < 13);
  assert.match(context.at(-1), /^11:/);
  assert.ok(context.reduce((sum, text) => sum + estimateMessageTokens(text), 0) <= 80);
  assert.match(notice(h), /更早的装不下，没带/);
});

test('without a handoff originals alone are carried without model work or creating a handoff', async t => {
  const h = await rig(t);
  await h.complete('a', 'first question');
  const count = h.prompts.length;
  await h.complete('b', 'next question');
  assert.equal(h.prompts.length - count, 1, 'only her current line invokes a turn');
  assert.deepEqual(texts(h.context()), ['first question', 'a-answer']);
  assert.equal(fs.existsSync(washDirectories(h.root, 'a').handoff), false);
  assert.equal(fs.existsSync(washDirectories(h.root, 'b').handoff), false);
  assert.equal(notice(h), '已携带此前的对话消息，从「A」接力到「B」。');
  assert.equal(relayEnd(h).count, 2);
});

test('an empty archive without handoffs keeps the target session and sends normally', async t => {
  const h = await rig(t), old = seedTarget(h, 'b', 'old unchanged');
  await h.complete('b', 'first actual line');
  assert.equal(h.manager.runtime('b').localSessionId, old.localSessionId);
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  assert.equal(h.prompts.filter(item => item.text === 'first actual line').length, 1);
  assert.equal(notice(h), undefined);
  assert.equal(h.flows.filter(row => row.text.startsWith('没能把聊天带过来：')).at(-1)?.text, '没能把聊天带过来：没有找到可带的聊天记录');
  assert.deepEqual([relayEnd(h).ok, relayEnd(h).count, relayEnd(h).reason], [true, 0, '没有找到可带的聊天记录']);
});

for (const size of [null, new Error('model catalog unavailable')]) test(`unreadable capacity ${size === null ? 'null' : 'error'} uses 40000`, async t => {
  const h = await rig(t, { size });
  h.record('a', 'user', '中'.repeat(23000));
  h.record('a', 'assistant', '中'.repeat(18000));
  await h.complete('b', 'capacity fallback');
  assert.deepEqual(texts(h.context()), ['中'.repeat(18000)]);
  assert.match(notice(h), /更早的装不下/);
});

test('automatic token wash reserves the prewrite margin even with a larger model capacity', async t => {
  const h = await rig(t, { size: 200000, autoWash: { enabled: true, by: 'tokens', limit: 50000 } });
  h.record('a', 'user', '中'.repeat(12000));
  h.record('a', 'assistant', '中'.repeat(8000));
  await h.complete('b', 'below prewrite');
  const messages = texts(h.context());
  assert.deepEqual(messages, ['中'.repeat(8000)]);
  assert.ok(messages.reduce((sum, text) => sum + estimateMessageTokens(text), 0) < 20000);
});

test('newest valid handoff is chosen by mtime across all mains, skipping broken, empty and header-only files', async t => {
  const h = await rig(t);
  h.handoff('a', 'zz.md', 'OLDER-BY-MTIME', '2026-01-01T00:00:00Z');
  h.handoff('c', 'aa.md', 'NEWEST-VALID', '2026-01-02T00:00:00Z');
  h.handoff('c', 'zz.md', 'OLDER-SAME-WINDOW', '2026-01-01T12:00:00Z');
  h.handoff('c', 'newer-empty.md', ' \n', '2026-01-03T00:00:00Z');
  h.handoff('c', 'header-only.md', '> 会话 1 · 2026-01-01 00:00 ～ 2026-01-05 00:00\n', '2026-01-05T00:00:00Z');
  const invalid = h.handoff('c', 'newer-broken.md', 'deleted', '2026-01-04T00:00:00Z');
  fs.unlinkSync(invalid); fs.mkdirSync(invalid);
  assert.equal(readLatestHandoff(fs, washDirectories, h.root, 'c', 0), '');
  assert.equal(readLatestHandoff(fs, washDirectories, h.root, 'c', Date.parse('2026-01-04T12:00:00Z')), '');
  await h.complete('b', 'choose mtime');
  assert.deepEqual(texts(h.context()), ['NEWEST-VALID']);
  assert.equal(notice(h), '已携带此前的对话消息，从「A」接力到「B」。');
  assert.equal(relayEnd(h).count, 0);
});

test('prewritten handoffs are never consumed or waited on, whether still writing or ready', async t => {
  const h = await rig(t);
  await h.complete('a', 'real archive');
  const dir = washDirectories(h.root, 'a').handoffPrewrite;
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'ready.md'), 'NOT-A-PUBLISHED-HANDOFF');
  for (const method of ['takeHandoffPrewrite', 'readyHandoffPrewrite']) t.mock.method(h.manager, method, () => assert.fail(method));
  await h.complete('b', 'ignore prewrite');
  assert.deepEqual(texts(h.context()), ['real archive', 'a-answer']);
  assert.equal(fs.readFileSync(path.join(dir, 'ready.md'), 'utf8'), 'NOT-A-PUBLISHED-HANDOFF');
});

test('side, deleted-window and other-workspace originals are excluded while current mains remain', async t => {
  const h = await rig(t);
  h.record('a', 'user', 'main included');
  for (const id of ['side', 'c', 'desk']) h.record(id, 'user', `${id} excluded`);
  h.manager.runtime('c');
  assert.equal(h.manager.remove('c'), true);
  await h.complete('b', 'filter origins');
  assert.deepEqual(texts(h.context()), ['main included']);
});

test('interleaved originals from two mains are merged in time order across pages', async t => {
  const h = await rig(t, { size: 200000 });
  const expected = [], start = Date.parse('2026-01-01T00:00:00Z');
  h.ctx.store.transaction(() => {
    for (let index = 0; index < 300; index++) for (const [offset, id] of [[0, 'a'], [1, 'b']]) {
      h.record(id, 'user', `${id}${index}`, new Date(start + (index * 2 + offset) * 1000).toISOString());
      expected.push(`${id}${index}`);
    }
  })();
  await h.complete('b', 'merge two mains');
  assert.deepEqual(texts(h.context()), expected);
});

test('waiting carries the old main final reply, not the current or following queued human line, each sent once', async t => {
  const h = await rig(t);
  await h.chat('a', 'A still working');
  await until(() => h.prompts.length === 1, 'A busy');
  const current = h.chat('b', 'CURRENT-QUEUED');
  await until(() => h.flows.some(event => event.text.includes('等 A')), 'switch waits');
  const following = h.chat('b', 'FOLLOWING-QUEUED');
  await until(() => h.ctx.store.msg.all.all('dm-b').some(row => row.content === 'FOLLOWING-QUEUED'), 'following saved');
  await h.reply('a', 'A FINAL REPLY');
  assert.equal((await current).status, 200);
  await until(() => h.prompts.some(row => row.text === 'CURRENT-QUEUED'), 'current sent');
  assert.deepEqual(texts(h.context()), ['A still working', 'A FINAL REPLY']);
  await h.reply('b');
  assert.equal((await following).status, 200);
  await until(() => h.prompts.some(row => row.text === 'FOLLOWING-QUEUED'), 'following sent');
  await h.reply('b');
  for (const text of ['CURRENT-QUEUED', 'FOLLOWING-QUEUED']) assert.equal(h.prompts.filter(row => row.text === text).length, 1);
});

test('imported old words with newer IDs do not stop reading genuine post-handoff originals', async t => {
  const h = await rig(t);
  h.handoff('a', 'handoff.md', 'IMPORT-SUMMARY', '2026-01-02T00:00:00Z');
  h.record('a', 'user', 'after handoff', '2026-01-03T00:00:00Z');
  h.ctx.conversationArchive.repository.import({ messageId: 987654, at: '2026-01-01T00:00:00Z', speaker: '她',
    windowId: 'a', source: 'App', content: 'imported older words', localSessionId: null }, { partition: '', workspaceId: 'companion' });
  h.record('a', 'assistant', 'unparseable time retained', 'not-a-date');
  await h.complete('b', 'import boundary');
  assert.deepEqual(texts(h.context()), ['IMPORT-SUMMARY', 'after handoff', 'unparseable time retained']);
});

test('unready archive behaves as no originals and never reads an old archive file', async t => {
  const h = await rig(t), old = seedTarget(h, 'b', 'before migration');
  h.record('a', 'user', 'not ready words');
  const repository = h.ctx.conversationArchive.repository;
  const read = t.mock.method(repository, 'before', repository.before.bind(repository));
  const positive = h.ctx.conversationArchive.before(h.manager.get('b'), ['a'],
    { at: Number.MAX_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(positive.entries.map(row => row.content), ['not ready words']);
  assert.equal(read.mock.callCount(), 1);
  read.mock.resetCalls();
  h.ctx.conversationArchive.ready = false;
  await h.complete('b', 'ready false');
  assert.equal(read.mock.callCount(), 0);
  assert.equal(h.manager.runtime('b').localSessionId, old.localSessionId);
  assert.equal(h.prompts.filter(row => row.text === 'ready false').length, 1);
  assert.equal(h.flows.filter(row => row.text.startsWith('没能把聊天带过来：')).at(-1)?.text, '没能把聊天带过来：没有找到可带的聊天记录');
  assert.equal(h.ctx.logbook.query({}).entries.some(row => row.text.includes('对话接力失败')), false);
});

test('Claude target uses its shared writer and the Claude conversation reader recovers the carried words', async t => {
  const h = await rig(t, { runner: 'claude' }), old = seedTarget(h, 'b', 'old Claude record');
  h.record('a', 'user', 'question for Claude'); h.record('a', 'assistant', 'answer before Claude');
  await h.complete('b', 'current Claude line');
  const rt = h.manager.runtime('b');
  const result = await readClaudeCodeConversation(rt.currentSessionFile());
  assert.deepEqual(result.messages.map(row => [row.role, row.text]), [['user', 'question for Claude'], ['assistant', 'answer before Claude']]);
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  assert.equal(h.prompts.filter(row => row.text === 'current Claude line').length, 1);
});

test('a runner without session files uses the shared opening writer and newSession with the same originals', async t => {
  const h = await rig(t, { runner: 'exec' });
  h.handoff('a', 'handoff.md', 'OPENING-SUMMARY', '2026-01-02T00:00:00Z');
  h.record('a', 'user', 'opening words'); h.record('a', 'assistant', 'opening reply');
  const rt = h.manager.runtime('b'), old = rt.localSessionId;
  await h.complete('b', 'current exec line');
  assert.notEqual(rt.localSessionId, old);
  assert.equal(fs.readFileSync(rt.currentOpeningHandoffFile(), 'utf8'), 'OPENING-SUMMARY\n\n她：opening words\n\nA：opening reply');
  assert.equal(h.prompts.filter(row => row.text === 'current exec line').length, 1);
});

for (const failure of ['write', 'adopt', 'switch', 'busy']) test(`carry ${failure} failure warns, delivers to old session and releases the change lock`, async t => {
  const h = await rig(t), old = seedTarget(h, 'b', 'failure old session');
  h.record('a', 'user', 'failure source');
  const rt = h.manager.runtime('b');
  const activate = CompanionActive.prototype.activate;
  let activationError;
  t.mock.method(CompanionActive.prototype, 'activate', async function (...args) {
    try { return await activate.apply(this, args); }
    catch (error) { activationError = error; throw error; }
  });
  if (failure === 'write') {
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, ...args) => {
      if (typeof file === 'string' && path.dirname(file) === rt.cfg.pi.sessionDir && file !== old.path) {
        throw Object.assign(new Error('private text'), { code: 'EACCES' });
      }
      return write(file, ...args);
    });
  }
  else if (failure === 'adopt') t.mock.method(rt, 'adoptSession', () => false);
  else t.mock.method(rt, 'switchSession', () => failure === 'busy' ? { ok: false, reason: 'busy' } : (() => { throw new Error('switch failed'); })());
  assert.equal((await h.chat('b', `deliver on ${failure}`)).status, 200);
  await until(() => h.flows.some(event => event.text.startsWith('没能把聊天带过来：')), 'carry failure reported');
  assert.equal(activationError, undefined, 'failed carry must not reject her normal delivery');
  assert.equal(rt.localSessionId, old.localSessionId);
  assert.equal(rt.sessionChangeActive, false, 'failed carry must release its session-change lock');
  await until(() => h.prompts.some(row => row.text === `deliver on ${failure}`), 'failed carry still sends her current line');
  await h.reply('b');
  assert.equal(h.prompts.filter(row => row.text === `deliver on ${failure}`).length, 1);
  assert.ok(h.flows.some(event => event.text.startsWith('没能把聊天带过来：')));
  assert.ok(h.ctx.logbook.query({}).entries.some(row => row.level === 'warn' && row.text.includes('对话接力失败')));
});

test('handoff read, session adoption and switch are synchronous before a group call can enter the newly selected main', async t => {
  const h = await rig(t);
  h.record('a', 'user', 'atomic carry source');
  let finished = false, group;
  const latest = CompanionCarry.prototype.latest;
  t.mock.method(CompanionCarry.prototype, 'latest', function (...args) {
    queueMicrotask(() => { assert.ok(finished, 'carry has finished before microtasks can enter X');
      group = h.call('POST', '/api/group/chat', { message: '@Companion atomic-group' }); });
    return latest.apply(this, args);
  });
  const rt = h.manager.runtime('b'), switching = rt.switchSession;
  t.mock.method(rt, 'switchSession', function (...args) { const result = switching.apply(this, args); finished = true; return result; });
  await h.complete('b', 'atomic current');
  await until(() => group, 'group created');
  assert.equal((await group).status, 200);
  await until(() => h.prompts.some(row => row.text.includes('atomic-group')), 'group delivered');
  assert.ok(h.prompts.filter(row => row.id === 'b').every(row => row.sessionId === rt.sessionId));
  assert.deepEqual(texts(h.context()), ['atomic carry source']);
  await h.reply('b');
});

test('same active main and restored selection on backend restart never carry again', async t => {
  const h = await rig(t);
  h.record('a', 'user', 'once only source');
  await h.complete('b', 'initial switch');
  const rt = h.manager.runtime('b'), local = rt.localSessionId;
  t.mock.method(CompanionCarry.prototype, 'run', () => assert.fail('same main must not carry'));
  await h.complete('b', 'same main');
  assert.equal(rt.localSessionId, local);
  const restarted = new AgentManager(h.manager.list(), { dataDir: h.dir });
  const active = new CompanionActive({ manager: restarted, workspace: h.ctx.workspace, directory: h.dir, logbook: h.ctx.logbook });
  t.after(() => restarted.destroyAll());
  assert.equal(active.current('companion').id, 'b');
  assert.equal(active.prepare('b', null, () => true, { messageRowId: 100 }), null);
});

test('switching back to A writes a new session and preserves its former session bytes', async t => {
  const h = await rig(t);
  await h.complete('a', 'A initial');
  const cfg = h.manager.get('a'), oldId = h.manager.runtime('a').localSessionId;
  const oldFile = findPiSessionFile(fs, cfg.pi.sessionDir, h.manager.runtime('a').sessionId), oldBytes = fs.readFileSync(oldFile);
  await h.complete('b', 'B intervening');
  await h.complete('a', 'A returns');
  assert.notEqual(h.manager.runtime('a').localSessionId, oldId);
  assert.deepEqual(fs.readFileSync(oldFile), oldBytes);
  assert.deepEqual(texts(h.context('a')), ['A initial', 'a-answer', 'B intervening', 'b-answer']);
});

test('live relay switch off keeps the old target session and sends once without waiting for capacity', async t => {
  let releaseSize, beginLookup;
  const size = new Promise(resolve => { releaseSize = resolve; });
  const lookup = new Promise(resolve => { beginLookup = resolve; });
  t.after(() => releaseSize(40000));
  const h = await rig(t, { size }), old = seedTarget(h, 'b', 'switched off target');
  h.record('a', 'user', 'positive source');
  const patch = await h.call('PATCH', '/api/workspaces/companion', { conversationRelay: { enabled: false } });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  const latest = t.mock.method(CompanionCarry.prototype, 'latest', CompanionCarry.prototype.latest);
  const capacity = CompanionCarry.prototype.capacity;
  const reading = t.mock.method(CompanionCarry.prototype, 'capacity', function (...args) {
    beginLookup('capacity');
    return capacity.apply(this, args);
  });
  const received = () => h.prompts.some(row => row.text === 'relay off');
  const sending = h.chat('b', 'relay off');
  const first = await Promise.race([lookup, until(received, 'off delivers before capacity resolves').then(() => 'delivered')]);
  releaseSize(40000);
  assert.equal((await sending).status, 200);
  await until(received, 'off delivers to the old session');
  await h.reply('b');
  assert.equal(first, 'delivered');
  assert.equal(reading.mock.callCount(), 0);
  assert.equal(latest.mock.callCount(), 0);
  assert.equal(h.manager.runtime('b').localSessionId, old.localSessionId);
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  assert.equal(h.prompts.filter(row => row.text === 'relay off').length, 1);
  assert.equal(notice(h), undefined);
  assert.equal(h.flows.some(row => row.text.startsWith('没能把聊天带过来：')), false);
  assert.equal(h.ctx.logbook.query({}).entries.some(row => row.text.includes('对话接力失败')), false);
  assert.equal((await h.call('PATCH', '/api/workspaces/companion', { conversationRelay: { enabled: true } })).status, 200);
  await h.complete('a', 'relay on positive control');
  assert.equal(reading.mock.callCount(), 1);
  assert.equal(latest.mock.callCount(), 1);
  assert.match(notice(h), /^已携带此前的对话消息/);
});

test('relay disabled while capacity is pending keeps the old session and delivers the current line once', async t => {
  let releaseSize, lookupStarted = false;
  const pending = new Promise(resolve => { releaseSize = resolve; });
  t.after(() => releaseSize(40000));
  const h = await rig(t, { size: () => { lookupStarted = true; return pending; } });
  const old = seedTarget(h, 'b', 'old target during capacity lookup');
  h.record('a', 'user', 'waiting relay source');
  const latest = t.mock.method(CompanionCarry.prototype, 'latest', CompanionCarry.prototype.latest);
  const sending = h.chat('b', 'disabled during capacity');
  await until(() => lookupStarted, 'capacity lookup started with relay enabled');
  assert.equal((await h.call('PATCH', '/api/workspaces/companion', { conversationRelay: { enabled: false } })).status, 200);
  releaseSize(40000);
  assert.equal((await sending).status, 200);
  await until(() => h.prompts.some(row => row.text === 'disabled during capacity'), 'current line delivered after disabling relay');
  await h.reply('b');
  assert.equal(h.manager.runtime('b').localSessionId, old.localSessionId);
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  assert.equal(h.prompts.filter(row => row.text === 'disabled during capacity').length, 1);
  assert.equal(latest.mock.callCount(), 0);
  assert.equal(notice(h), undefined);
  assert.equal(h.flows.some(row => row.text.startsWith('没能把聊天带过来：')), false);
  assert.equal((await h.call('PATCH', '/api/workspaces/companion', { conversationRelay: { enabled: true } })).status, 200);
  await h.complete('a', 'enabled relay positive control');
  assert.equal(latest.mock.callCount(), 1);
  assert.match(notice(h), /^已携带此前的对话消息/);
});

test('messages-and-tools falls back to originals when the previous session is unavailable', async t => {
  const h = await rig(t, { relay: { enabled: true, content: 'messages_and_tools' } });
  h.record('a', 'user', 'messages only'); h.record('a', 'assistant', 'plain response');
  await h.complete('b', 'tools not added');
  assert.deepEqual(texts(h.context()), ['messages only', 'plain response']);
  assert.ok(h.flows.some(event => event.text.includes('原来的会话读不出来，这回只带了对话消息。')));
});

test('slash commands pass their message row ID so the command is delivered once rather than imported into the new session', async t => {
  const h = await rig(t);
  h.record('a', 'user', 'before command');
  t.mock.method(h.manager.runtime('b'), 'readCommands', async () => ({ known: true, commands: [{ name: 'usage' }] }));
  assert.equal((await h.call('POST', '/api/agent/b/command', { command: '/usage' })).status, 200);
  await until(() => h.prompts.some(row => row.text === '/usage'), 'command arrived');
  assert.deepEqual(texts(h.context()), ['before command']);
  assert.equal(h.prompts.filter(row => row.text === '/usage').length, 1);
  await h.reply('b');
});

test('bounded backwards pages stop within fitting pages plus one', async t => {
  const h = await rig(t, { size: 1000 });
  h.ctx.store.transaction(() => {
    for (let index = 0; index < 2000; index++) h.record('a', index % 2 ? 'assistant' : 'user', `${index}:` + '中'.repeat(25));
  })();
  const repository = h.ctx.conversationArchive.repository;
  const before = t.mock.method(repository, 'before', repository.before.bind(repository));
  const whole = t.mock.method(repository, 'entries', repository.entries.bind(repository));
  assert.equal(repository.entries({ partition: '', workspaceId: 'companion' }).length, 2000);
  assert.equal(whole.mock.callCount(), 1);
  whole.mock.resetCalls();
  await h.complete('b', 'bounded newest tail');
  assert.ok(before.mock.callCount() > 0 && before.mock.callCount() <= 2, 'pages <= fitting pages + 1');
  assert.equal(whole.mock.callCount(), 0);
  assert.match(texts(h.context()).at(-1), /^1999:/);
  assert.match(notice(h), /更早的装不下/);
});

for (const lateBackfill of [false, true]) test(`latest original time survives overflowing late imports: ${lateBackfill}`, async t => {
  const h = await rig(t, { size: 100 });
  h.handoff('a', 'handoff.md', 'REVIEW-SUMMARY', '2026-01-02T00:00:00Z');
  const fresh = () => h.record('a', 'assistant', 'MOST-RECENT-LIVE-REPLY', '2026-01-04T00:00:00Z');
  if (lateBackfill) fresh();
  for (let index = 1; index <= 3; index++) {
    assert.equal(h.ctx.conversationArchive.repository.import({ messageId: 990000 + index,
      at: `2026-01-03T00:00:0${index}Z`, speaker: '她', windowId: 'a', source: 'App',
      content: `${index}-older-${'旧'.repeat(28)}`, localSessionId: null }, { partition: '', workspaceId: 'companion' }), 'imported');
  }
  if (!lateBackfill) fresh();
  assert.equal(h.ctx.conversationArchive.sourceFor(h.manager.get('a')).length, 4);
  await h.complete('b', 'REVIEW-SWITCH-CURRENT');
  assert.equal(texts(h.context())[0], 'REVIEW-SUMMARY');
  assert.equal(texts(h.context()).at(-1), 'MOST-RECENT-LIVE-REPLY');
  assert.match(notice(h), /更早的装不下，没带/);
  assert.equal(h.prompts.filter(row => row.text === 'REVIEW-SWITCH-CURRENT').length, 1);
});

for (const excluded of [0, 50000]) test(`database filters main originals before paging with ${excluded} side rows`, { timeout: 60000 }, async t => {
  const h = await rig(t, { size: 1000 });
  h.record('a', 'user', 'known main original');
  h.ctx.store.transaction(() => {
    for (let index = 0; index < excluded; index++) h.record('side', 'user', `excluded ${index}`);
  })();
  const repository = h.ctx.conversationArchive.repository;
  const before = t.mock.method(repository, 'before', repository.before.bind(repository));
  const query = repository.q.before, sql = query.sourceSQL;
  const reads = t.mock.method(query, 'all', query.all.bind(query));
  await h.complete('b', 'filtered before paging');
  assert.deepEqual(texts(h.context()), ['known main original']);
  assert.equal(before.mock.callCount(), 1);
  assert.ok(reads.mock.callCount() > 0);
  const explain = (statement, args) => h.ctx.store.db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...args)
    .map(row => row.detail).join('\n');
  const range = /SEARCH o USING (?:COVERING )?INDEX .*original_time(?:\s*,\s*message_id\))?\s*</;
  const sorted = sql.replace('ORDER BY o.original_time DESC', 'ORDER BY -o.original_time DESC');
  const unbounded = sql.replace('(o.original_time, o.message_id) < (?, ?)', '? IS NOT NULL AND ? IS NOT NULL');
  assert.notEqual(sorted, sql);
  assert.notEqual(unbounded, sql);
  for (const { arguments: args } of reads.mock.calls) {
    assert.match(explain(sorted, args), /TEMP B-TREE/);
    assert.doesNotMatch(explain(unbounded, args), range);
    const plan = explain(sql, args);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
    assert.match(plan, range);
    assert.match(plan, /<expr>=\? AND original_time\s*</, 'the window is part of the index range');
  }
});

test('old origins migrate atomically to stored non-null times and keep cursor order across reopen', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-origins-upgrade-'));
  const file = path.join(root, 'store.db');
  let store = open(file);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.db.exec(`CREATE TABLE conversation_message_origins (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id), workspace_id TEXT NOT NULL,
    partition TEXT NOT NULL, window_json TEXT NOT NULL
  )`);
  const times = ['2026-01-03T03:00:00+03:00', '2026-01-02T23:59:59Z', 'not-a-date', '2026-01-03T00:00:00.000Z'];
  const bind = store.db.prepare('INSERT INTO conversation_message_origins VALUES (?, ?, ?, ?)');
  for (const [index, at] of times.entries()) {
    const row = store.msg.insert.run('dm-a', 'user', `original-${index}`, at, JSON.stringify({ caller: 'dm' }));
    bind.run(Number(row.lastInsertRowid), 'companion', '', JSON.stringify({ id: 'a', displayName: 'A', runner: 'pi' }));
  }
  const original = store.db.prepare('SELECT * FROM messages ORDER BY id').all();
  store.db.exec(`CREATE TRIGGER interrupt_origins BEFORE UPDATE ON conversation_message_origins
    BEGIN SELECT RAISE(ABORT, 'interrupted origins migration'); END`);
  assert.throws(() => new ConversationRepository(store), /interrupted origins migration/);
  assert.equal(store.db.prepare('PRAGMA table_info(conversation_message_origins)').all()
    .some(column => column.name === 'original_time'), false);
  assert.deepEqual(store.db.prepare('SELECT * FROM messages ORDER BY id').all(), original);
  store.db.exec('DROP TRIGGER interrupt_origins');
  const repository = new ConversationRepository(store);
  const column = store.db.prepare('PRAGMA table_info(conversation_message_origins)').all()
    .find(item => item.name === 'original_time');
  assert.equal(column.notnull, 1);
  const stored = store.db.prepare('SELECT message_id, original_time FROM conversation_message_origins ORDER BY message_id').all();
  assert.deepEqual(stored.map(row => row.original_time), times.map(at => Number.isNaN(Date.parse(at)) ? Number.MAX_SAFE_INTEGER : Date.parse(at)));
  const scope = { partition: '', workspaceId: 'companion' };
  const cursor = { at: Number.MAX_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(repository.before(scope, ['a'], cursor).entries.map(row => row.content),
    ['original-2', 'original-3', 'original-0', 'original-1']);
  assert.deepEqual(repository.before(scope, ['a'], { at: Date.parse(times[3]), id: 4 }).entries.map(row => row.messageId), [1, 2]);
  store.close();
  store = open(file);
  assert.deepEqual(store.db.prepare('SELECT message_id, original_time FROM conversation_message_origins ORDER BY message_id').all(), stored);
  const restarted = new ConversationRepository(store);
  assert.deepEqual(restarted.before(scope, ['a'], cursor).entries.map(row => row.messageId), [3, 4, 1, 2]);
  assert.deepEqual(store.db.prepare('SELECT * FROM messages ORDER BY id').all(), original);
});

test('backwards paging stops at the handoff even when several older pages remain', async t => {
  const h = await rig(t);
  h.handoff('a', 'handoff.md', 'BOUNDED-SUMMARY', '2026-01-02T00:00:00Z');
  h.ctx.store.transaction(() => {
    for (let index = 0; index < 600; index++) h.record('a', 'user', `old ${index}`, '2026-01-01T00:00:00Z');
    for (let index = 0; index < 201; index++) h.record('a', 'user', `after ${index}`, '2026-01-03T00:00:00Z');
  })();
  const repository = h.ctx.conversationArchive.repository;
  const before = t.mock.method(repository, 'before', repository.before.bind(repository));
  await h.complete('b', 'stop at handoff');
  assert.deepEqual(texts(h.context()), ['BOUNDED-SUMMARY', ...Array.from({ length: 201 }, (_, index) => `after ${index}`)]);
  assert.ok(before.mock.callCount() > 0 && before.mock.callCount() <= 3, 'post-handoff pages plus at most one');
});

test('capacity resolves across a real event-loop turn before committing the new main', async t => {
  let h, capacityReady = false;
  const groups = [], commits = [];
  h = await rig(t, { size: async () => {
    await delay(0);
    const group = h.call('POST', '/api/group/chat', { message: '@Companion during-capacity' });
    assert.equal((await group).status, 200);
    await until(() => h.prompts.some(row => row.text.includes('during-capacity')), 'group enters the current main');
    const prompt = h.prompts.find(row => row.text.includes('during-capacity'));
    groups.push(prompt.id);
    await h.reply(prompt.id);
    capacityReady = true;
    return 40000;
  } });
  h.record('a', 'user', 'capacity ordering source');
  const commit = CompanionActive.prototype.commit;
  t.mock.method(CompanionActive.prototype, 'commit', function (...args) {
    commits.push(capacityReady);
    return commit.apply(this, args);
  });
  await h.complete('b', 'after capacity');
  assert.deepEqual(commits, [true]);
  assert.deepEqual(groups, ['a']);
  assert.deepEqual(texts(h.context()), ['capacity ordering source']);
  const rt = h.manager.runtime('b');
  assert.ok(h.prompts.filter(row => row.id === 'b').every(row => row.sessionId === rt.sessionId));
});
