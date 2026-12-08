import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';
import {
  supportsAgentCommands, commandNameOf, commandModeOf, executionLabel,
  filterCommands, listEmptyText, listFilterEmptyText, listUnknownText, commandErrorText,
} from '../src/commands.js';
import { applyAgentEvent, fromHistory, reconcileHistory } from '../src/messages.js';

failOnConsoleErrors();

test('the capability gates the button: local always, remote only when its table says so', () => {
  assert.equal(supportsAgentCommands({ kind: 'local' }), true);
  assert.equal(supportsAgentCommands({ kind: 'ssh', capabilities: ['agent-commands'] }), true);
  assert.equal(supportsAgentCommands({ kind: 'ssh', capabilities: ['login'] }), false);
  assert.equal(supportsAgentCommands({ kind: 'ssh' }), false);
  assert.equal(supportsAgentCommands(null), false);
});

test('command mode is a leading slash only; a leading space is plain speech', () => {
  assert.equal(commandModeOf('/usage'), true);
  assert.equal(commandModeOf('/'), true);
  assert.equal(commandModeOf(' /usage'), false);
  assert.equal(commandModeOf('say /usage'), false);
  assert.equal(commandModeOf(''), false);
  assert.equal(commandNameOf('/usage 今天'), 'usage');
  assert.equal(commandNameOf('/'), '');
});

test('execution labels and command filtering follow the backend shape', () => {
  assert.equal(executionLabel('local'), '当场出结果');
  assert.equal(executionLabel('model'), '交给小机');
  assert.equal(executionLabel('unknown'), '不确定');
  assert.equal(executionLabel(undefined), '不确定');
  const commands = [{ name: 'usage' }, { name: 'skill:compaction' }, { name: 'fix-tests' }, { name: 'UPPER' }, null, {}];
  assert.deepEqual(filterCommands(commands, '').map(item => item.name), ['usage', 'skill:compaction', 'fix-tests', 'UPPER']);
  assert.deepEqual(filterCommands(commands, 'skill').map(item => item.name), ['skill:compaction']);
  assert.deepEqual(filterCommands(commands, 'upper').map(item => item.name), ['UPPER']);
  assert.equal(filterCommands(commands, 'nothing-matches').length, 0);
  assert.equal(listUnknownText({ liveCommandList: true }), '小机睡着了，先跟它说一句话，清单才拿得到');
  assert.equal(listUnknownText({ liveCommandList: false }), '这个窗口还没起过，说一句话以后就有清单');
  assert.equal(listEmptyText, '这个窗口没有能用的命令');
  assert.equal(listFilterEmptyText, '没有配得上这个名字的命令');
});

test('rejection wording: shell-owned point at their buttons, unavailable honors list knowledge, the rest pass through', () => {
  assert.equal(commandErrorText({ command: '/compact', error: '/compact changes shell-owned session or model state; use the existing window control instead' }), '这个用右下角那个按钮（压缩）');
  assert.equal(commandErrorText({ command: '/model', error: '…' }), '这个用底栏的模型选择');
  assert.equal(commandErrorText({ command: '/clear', error: '…' }), '这个用右下角那个按钮（换窗）');
  assert.equal(
    commandErrorText({ command: '/usage', error: '/usage is unavailable in this shell', capabilities: { liveCommandList: true }, listKnown: false }),
    '小机睡着了，先跟它说一句话，清单才拿得到');
  assert.equal(
    commandErrorText({ command: '/usage', error: '/usage is unavailable in this shell', capabilities: { liveCommandList: true }, listKnown: true }),
    '这个命令在 Pitapat 里用不了');
  assert.equal(
    commandErrorText({ command: '/hotkeys', error: '/hotkeys is unavailable in this shell', capabilities: { liveCommandList: false }, listKnown: false }),
    '这个命令在 Pitapat 里用不了');
  assert.equal(commandErrorText({ command: '/x', error: 'command persistence failed: db locked' }), 'command persistence failed: db locked');
});

test('fromHistory marks command rows and command-output rows and leaves plain rows alone', () => {
  const plainUser = fromHistory({ role: 'user', content: ' hello', ts: '2026-01-01T00:00:00Z', metadata: '{}' }, 'mouse');
  assert.equal(plainUser.command, undefined);
  const command = fromHistory({
    role: 'user', content: '/usage 今天', ts: '2026-01-01T00:00:01Z',
    metadata: JSON.stringify({ dm: true, type: 'command', command: 'usage' }),
  }, 'mouse');
  assert.equal(command.command, 'usage');
  assert.equal(command.role, 'user');
  assert.equal(command.text, '/usage 今天');
  const output = fromHistory({
    role: 'system', content: '用量还有很多', ts: '2026-01-01T00:00:02Z',
    metadata: JSON.stringify({ sender: 'system', type: 'command-output', command: 'usage' }),
  }, 'mouse');
  assert.deepEqual(output.commandOutput, { command: 'usage' });
  const plainSystem = fromHistory({ role: 'system', content: '普通系统行', ts: '2026-01-01T00:00:03Z', metadata: JSON.stringify({ sender: 'system' }) }, 'mouse');
  assert.equal(plainSystem.commandOutput, undefined);
});

test('an optimistic command row reconciles into its persisted row exactly once', () => {
  const rows = [{
    role: 'user', content: '/usage', ts: '2026-01-01T00:00:01Z',
    metadata: JSON.stringify({ dm: true, type: 'command', command: 'usage' }),
  }];
  const live = [{
    id: 'optimistic-1', role: 'user', name: 'You', text: '/usage', command: 'usage',
    date: '2026-01-01T00:00:01Z', phase: 'done', optimistic: true, attachments: [],
  }];
  const merged = reconcileHistory(rows, live, 'mouse');
  assert.equal(merged.length, 1);
  assert.equal(merged[0].command, 'usage');
  assert.equal(merged[0].optimistic, false);
  assert.equal(reconcileHistory(rows, merged, 'mouse').length, 1);
});

test('a streamed command-output block reconciles into its persisted row exactly once', () => {
  let room = { id: 'mouse', messages: [], active: null };
  room = applyAgentEvent(room, { type: 'command-output', command: 'usage', text: '额度还有 80%', ts: '2026-01-01T00:00:05Z' });
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].role, 'system');
  assert.deepEqual(room.messages[0].commandOutput, { command: 'usage' });
  const rows = [{
    role: 'system', content: '额度还有 80%', ts: '2026-01-01T00:00:05Z',
    metadata: JSON.stringify({ sender: 'system', type: 'command-output', command: 'usage' }),
  }];
  const merged = reconcileHistory(rows, room.messages, 'mouse');
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].commandOutput, { command: 'usage' });
  assert.equal(reconcileHistory(rows, merged, 'mouse').length, 1);
});

test('queue snapshots tag command rows that carry a queue identity, and clear when the turn comes', () => {
  const messageId = '00000000-0000-4000-8000-000000000010';
  const commandId = '00000000-0000-4000-8000-000000000011';
  let room = { id: 'mouse', state: 'busy', messages: [
    { id: 'u-1', role: 'user', text: '普通的话', clientMessageId: messageId, date: '2026-01-01T00:00:00Z', phase: 'done', optimistic: true },
    { id: commandId, role: 'user', text: '/usage', command: 'usage', clientMessageId: commandId, date: '2026-01-01T00:00:01Z', phase: 'done', optimistic: true, attachments: [] },
    { id: 'c-2', role: 'user', text: '/usage', command: 'usage', date: '2026-01-01T00:00:02Z', phase: 'done', optimistic: true, attachments: [] },
  ], active: null };
  room = applyAgentEvent(room, { type: 'queue:update', messages: [{ id: messageId, ahead: 1 }, { id: commandId, ahead: 2 }] });
  assert.equal(room.messages[0].queueAhead, 1, 'tracked direct messages keep their exact position');
  assert.equal(room.messages[1].queueAhead, 2, 'a named command row wears its position');
  assert.equal(room.messages[2].queueAhead, undefined, 'an anonymous command row stays untagged');
  room = applyAgentEvent(room, { type: 'queue:update', messages: [{ id: messageId, ahead: 1 }] });
  assert.equal(room.messages[1].queueAhead, undefined, 'its turn came — the mark drops');
  room = applyAgentEvent(room, { type: 'queue:update', messages: [] });
  assert.equal(room.messages[0].queueAhead, undefined);
});

const posts = h => h.requests.filter(request => request.options.method === 'POST');
const body = request => JSON.parse(request.options.body);

async function harness(t, command) {
  const reply = async ({ route, options }) => {
    if (route === '/api/agent/one/command' || route === '/api/agent/one/commands') return command(route, options);
    if (route === '/api/agent/one/history') return Response.json({ messages: [] });
  };
  return crewHarness(t, { reply });
}

test('sendCommand posts to /command (never /chat) and files one optimistic command row', async t => {
  const h = await harness(t, async () => Response.json({ ok: true }));
  const before = h.requests.length;
  const result = await h.call(crew => crew.sendCommand('one', '/usage 今天'));
  assert.equal(result.ok, true);
  assert.deepEqual(h.requests.slice(before).map(request => `${request.options.method ?? 'GET'} ${request.route}`), ['POST /api/agent/one/command', 'GET /api/agent/one/history'],
    'the send itself is one POST; the only other request is the history read that follows it');
  assert.equal(posts(h)[0].route, '/api/agent/one/command');
  assert.equal(posts(h)[0].route.endsWith('/chat'), false);
  assert.equal(posts(h)[0].options.method, 'POST');
  assert.equal(body(posts(h)[0]).command, '/usage 今天');
  const messages = h.crew().rooms.one.messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '/usage 今天');
  assert.equal(messages[0].command, 'usage');
  assert.equal(messages[0].optimistic, true);
  assert.match(messages[0].clientMessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'the optimistic row wears its queue identity');
  assert.equal(body(posts(h)[0]).clientMessageId, messages[0].clientMessageId,
    'the backend gets the same identity, so the queue can name the row');
});

test('a rejected command pulls the optimistic row back and reports status and reason', async t => {
  const h = await harness(t, async () => Response.json({ error: '/compact changes shell-owned session or model state; use the existing window control instead' }, { status: 409 }));
  const result = await h.call(crew => crew.sendCommand('one', '/compact'));
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.match(result.error, /shell-owned/);
  assert.equal(h.crew().rooms.one.messages.length, 0, 'nothing persists for a rejected command');
});

test('listCommands asks the backend fresh every time', async t => {
  let reply = { known: true, commands: [{ name: 'usage', description: '看额度', execution: 'local' }] };
  const h = await harness(t, async () => Response.json(reply));
  const before = h.requests.length;
  assert.deepEqual(await h.call(crew => crew.listCommands('one')), reply);
  reply = { known: false, commands: [] };
  assert.deepEqual(await h.call(crew => crew.listCommands('one')), reply, 'the second open re-asks instead of serving a cached list');
  const reads = h.requests.slice(before);
  assert.deepEqual(reads.map(request => request.route), ['/api/agent/one/commands', '/api/agent/one/commands']);
  assert.equal(reads[0].options.cache, 'no-store');
});
