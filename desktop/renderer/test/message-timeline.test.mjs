import test from 'node:test';
import assert from 'node:assert/strict';
import messageTimeline, { conversationMessageTimeline } from '../src/messageTimeline.js';
import { applyAgentEvent, reconcileHistory, replaceTurnSnapshot } from '../src/messages.js';
import { emptyRoom, roomEvent } from '../src/roomEvents.js';

const at = second => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;
const item = (id, second, type = 'tool') => type === 'flow'
  ? { id, type, kind: 'process', text: id, ts: at(second) }
  : { id, type, name: id, text: id, status: 'done', startedAt: at(second) };
const turn = (items, values = {}) => ({
  id: 'turn', role: 'assistant', date: at(9), phase: 'done', attachments: [{ name: 'last.txt' }],
  turnId: 'turn-record',
  turn: { version: 1, id: 'turn-record', startedAt: at(9), durationMs: 30000, incomplete: false, items },
  ...values,
});
const row = (id, second, values = {}) => ({ id, role: 'system', text: id, date: at(second), ...values });
const segments = result => result.filter(message => message.timelineSegment);
const shape = result => result.map(message => message.timelineSegment
  ? message.turn.items.map(entry => entry.id)
  : `${message.role}:${message.text}`);
const historyRow = (role, content, second, metadata = {}) => ({
  role, content, ts: at(second), metadata: JSON.stringify(metadata),
});


test('one middle delivery cuts a turn into before, delivery, and after blocks', () => {
  const result = messageTimeline([turn([item('one', 10), item('two', 20)]), row('group', 15, { delivery: 'group' })]);
  assert.deepEqual(result.map(message => message.id), ['turn:timeline:0', 'group', 'turn:timeline:1']);
  assert.deepEqual(segments(result).map(message => message.turn.items.map(entry => entry.id)), [['one'], ['two']]);
  assert.equal(result[0].timelineSegment.continuation, false);
  assert.equal(result[2].timelineSegment.continuation, true);
  assert.equal(result[0].attachments.length, 0);
  assert.equal(result[2].attachments.length, 1);
});

test('interleaved side-window replies keep their own stable row, waiting state and terminal result', () => {
  const flow = (id, phase, second) => row(`${id}-${phase}`, second, { flow: { kind: 'progress', mainWindowMessage: { id, phase } } });
  const started = [flow('first', 'received', 1), flow('second', 'received', 2), flow('first', 'started', 3)];
  const chatTimeline = messages => messageTimeline(messages, {});
  const waiting = chatTimeline(started);
  assert.deepEqual(messageTimeline(started), started, 'terminal keeps the ungrouped flow');
  assert.equal(waiting.at(-1).flow.mainWindowMessage.phase, 'started');
  assert.equal(waiting.filter(message => message.id.startsWith('main-window-reply:')).length, 1);
  const finished = chatTimeline([...started, flow('second', 'started', 4), flow('second', 'failed', 5), flow('first', 'done', 6)]);
  assert.deepEqual(finished.map(message => [message.id, message.flow.mainWindowMessage.phase]), [
    ['first-received', 'received'], ['second-received', 'received'], [waiting.at(-1).id, 'done'], ['main-window-reply:second', 'failed'],
  ]);
  assert.equal(finished[2].date, started[2].date);
  const legacy = row('old', 7, { flow: { kind: 'progress', text: '这句回给副窗了' } });
  assert.equal(chatTimeline([legacy])[0], legacy);
});

test('live and reopened relay rows bind the failed delivery to its own answer and look up the window name', () => {
  const events = [
    { type: 'flow', id: 'event-1', kind: 'progress', text: '收到副窗递话：\n请回主窗', ts: at(1), mainWindowMessage: { id: 'relay', phase: 'received', main: 'main', side: 'side' } },
    { type: 'flow', id: 'event-2', kind: 'progress', text: '正在回复副窗', ts: at(2), mainWindowMessage: { id: 'relay', phase: 'started', main: 'main', side: 'side' } },
    { type: 'flow', id: 'event-3', kind: 'progress', text: '没有送到副窗', ts: at(3), mainWindowMessage: { id: 'relay', phase: 'failed', main: 'main', side: 'side', reason: 'undelivered', answer: '主窗原话' } },
  ];
  const room = events.reduce(applyAgentEvent, { messages: [] });
  const reopened = reconcileHistory(events.map((flow, i) => historyRow('system', flow.text, i + 1, { type: 'conversation-flow', flow })), [], 'main');
  const select = messages => messageTimeline(messages, { sides: [{ id: 'side', displayName: '改过名的副窗', mouseName: '共同的工作区鼠名' }] }).map(message => [message.flow.mainWindowMessage, message.flow.mainWindowPresentation]);
  const actual = select(room.messages);
  assert.deepEqual(actual, select(reopened));
  assert.deepEqual(actual.at(-1), [events.at(-1).mainWindowMessage, { peerName: '改过名的副窗' }]);
});

test('known relay is one folded row in its assistant turn, without a second copy in live or history', () => {
  const flow = (phase, second, fields = {}) => ({
    type: 'flow', id: `relay-${phase}`, kind: 'progress', text: phase, ts: at(second),
    mainWindowMessage: { id: 'relay', phase, main: 'main', side: 'side', ...fields },
  });
  const received = flow('received', 1);
  const started = flow('started', 2, { mainTurnId: 'relay-turn' });
  const done = flow('done', 12, { mainTurnId: 'relay-turn', answer: '副窗的原话' });
  const select = messages => messageTimeline(messages, { agents: { side: { displayName: '副窗甲' } } });
  const open = [received, started].reduce(applyAgentEvent, { messages: [] });
  assert.equal(select(open.messages).at(-1).role, 'assistant', 'uses assistant layout even before text arrives');
  assert.equal(select(open.messages).at(-1).mainWindowReply.mainWindowMessage.phase, 'started');
  const streaming = applyAgentEvent(open, { type: 'chunk', turnId: 'relay-turn', text: '副窗的原话', ts: at(4) });
  const shown = select(streaming.messages);
  assert.equal(shown.filter(message => message.mainWindowReply).length, 1);
  assert.equal(shown.find(message => message.turnId === 'relay-turn').mainWindowReply.mainWindowMessage.answer, '副窗的原话');
  assert.equal(shown.find(message => message.turnId === 'relay-turn').text, '');
  assert.deepEqual(shown.find(message => message.turnId === 'relay-turn').turn.items, []);
  assert.equal(streaming.messages.at(-1).text, '副窗的原话', 'projection must not rewrite the source');

  const relayTurn = turn([item('thinking', 3), { ...item('private', 4, 'text'), text: '副窗的原话' }]).turn;
  const directTurn = { ...turn([{ ...item('direct', 8, 'text'), text: '给用户的话' }]).turn, id: 'direct-turn' };
  const receivedByFront = useHistory => useHistory
    ? reconcileHistory([
      historyRow('system', '', 1, { type: 'conversation-flow', flow: received }),
      historyRow('system', '', 2, { type: 'conversation-flow', flow: started }),
      historyRow('assistant', '副窗的原话', 5, { turn: { ...relayTurn, id: 'relay-turn' } }),
      historyRow('assistant', '给用户的话', 9, { turn: directTurn }),
      historyRow('system', '', 12, { type: 'conversation-flow', flow: done }),
    ], [], 'main')
    : [
      { type: 'reply', text: '副窗的原话', turn: { ...relayTurn, id: 'relay-turn' }, ts: at(5) },
      { type: 'reply', text: '给用户的话', turn: directTurn, ts: at(9) }, done,
    ].reduce(applyAgentEvent, streaming).messages;
  for (const history of [false, true]) {
    const output = select(receivedByFront(history));
    const relays = output.filter(message => message.mainWindowReply);
    assert.equal(relays.length, 1);
    assert.deepEqual(relays[0].turn.items.map(item => item.id), ['thinking']);
    assert.equal(relays[0].mainWindowReply.mainWindowMessage.phase, 'done');
    assert.equal(relays[0].mainWindowReply.mainWindowMessage.answer, '副窗的原话');
    assert.equal(relays[0].mainWindowReply.mainWindowPresentation.peerName, '副窗甲');
    assert.equal(output.find(message => message.turnId === 'direct-turn').turn.items[0].text, '给用户的话');
    assert.ok(output.every(message => !message.text?.includes('副窗的原话')));
  }
});

test('a relay round keeps the rows that came in during it in time order, all before its folded row', () => {
  const relayTurn = { version: 1, id: 'relay-turn', startedAt: at(1), durationMs: 5000, mainWindowReplyTo: { id: 'relay', side: 'side' }, items: [item('Read', 1), item('Write', 5)] };
  const history = reconcileHistory([
    historyRow('system', '', 2, { type: 'background-task', action: 'finished', taskId: 'independent', runId: 'run', name: '独立后台任务', backgroundPlacement: 'standalone' }),
    historyRow('user', '随后插的话', 3, { executionTurnId: 'relay-turn', interjection: 'delivered' }),
    historyRow('assistant', '回话', 6, { caller: 'main-window-message', turn: relayTurn }),
  ], [], 'main');
  const reply = history.find(message => message.role === 'assistant');
  const live = [{ ...reply, date: at(1) }, ...history.filter(message => message !== reply)];
  for (const messages of [live, history]) {
    const shown = conversationMessageTimeline(messages, { agents: {}, sides: [] }, null);
    assert.deepEqual(shown.map(message => message.backgroundTask ? 'background' : message.mainWindowReply ? 'relay' : message.text), ['background', '随后插的话', 'relay']);
    assert.deepEqual(shown.at(-1).turn.items.map(entry => entry.id), ['Read', 'Write']);
  }
});

test('a relay still waiting for its first thought keeps a letter that came in meanwhile above it, and the order holds once the thought arrives', () => {
  let room = { id: 'main', active: null, state: 'busy', messages: [] };
  const event = values => { room = applyAgentEvent(room, values); };
  const shown = () => conversationMessageTimeline(room.messages, { agents: {}, sides: [] }, room.active)
    .map(message => message.mainWindowReply ? 'relay' : message.flow?.mainWindowMessage?.phase);
  event({ type: 'flow', id: 'start-line', turn: false, kind: 'progress', text: '正在回复副窗「样张」', ts: at(1), mainWindowMessage: { id: 'relay', phase: 'started', side: 'side', main: 'main', mainTurnId: 'relay-turn' } });
  event({ type: 'activity', phase: 'waiting_model', turnId: 'relay-turn', ts: at(2) });
  event({ type: 'flow', id: 'other-letter', turn: false, kind: 'progress', text: '收到一条副窗递话', ts: at(3), mainWindowMessage: { id: 'other-relay', phase: 'received', side: 'other-side', main: 'main' } });
  assert.equal(room.active, null);
  assert.deepEqual(shown(), ['received', 'relay']);
  event({ type: 'thinking', id: 'thought', phase: 'start', turnId: 'relay-turn', ts: at(5) });
  assert.ok(room.active);
  assert.deepEqual(shown(), ['received', 'relay']);
});

test('a relay snapshot already folds its own text before any delivery row arrives', () => {
  const direct = historyRow('assistant', '给用户的话', 2);
  const owner = { id: 'relay-id', side: 'side' };
  const record = { ...turn([item('tool', 10), { ...item('reply', 11, 'text'), text: '回副窗的话' }]).turn,
    mainWindowReplyTo: owner };
  let room = replaceTurnSnapshot({ id: 'main', messages: reconcileHistory([direct], [], 'main') }, record);
  const select = () => messageTimeline(room.messages, { agents: { side: { displayName: '副窗甲' } } });
  const initial = select();
  assert.equal(initial[0].text, '给用户的话');
  assert.equal(initial[0].mainWindowReply, undefined);
  assert.equal(initial[1].text, '');
  assert.deepEqual(initial[1].turn.items.map(item => item.id), ['tool']);
  assert.deepEqual(initial[1].mainWindowReply.mainWindowMessage, { ...owner, mainTurnId: record.id, phase: 'started', answer: '回副窗的话' });
  assert.equal(initial[1].mainWindowReply.mainWindowPresentation.peerName, '副窗甲');
  room = applyAgentEvent(room, { type: 'chunk', text: '续一句', turnId: record.id, ts: at(12) });
  assert.match(select()[1].mainWindowReply.mainWindowMessage.answer, /续一句/);
  assert.equal(select()[1].text, '');
  room = applyAgentEvent(room, { type: 'flow', kind: 'progress', text: '完成', ts: at(13),
    mainWindowMessage: { ...owner, mainTurnId: record.id, phase: 'done' } });
  const after = select();
  assert.equal(after.length, 2);
  assert.equal(after[1].id, initial[1].id);
  assert.equal(after[1].mainWindowReply.mainWindowMessage.phase, 'done');
});

test('a page containing an answer alone folds it without inventing a receipt', () => {
  const owner = { id: 'relay-id', side: 'side' };
  const record = turn([{ ...item('reply', 10, 'text'), text: '同一句话' }]).turn;
  const direct = historyRow('assistant', '同一句话', 12, { turn: { ...record, id: 'direct', startedAt: at(11) } });
  const receipt = { kind: 'progress', text: '发送完成', mainWindowMessage: { ...owner, mainTurnId: record.id, phase: 'done' } };
  const select = rows => messageTimeline(reconcileHistory(rows, [], 'main'), {});
  for (const metadata of [{ turn: { ...record, mainWindowReplyTo: owner } }, { turn: record }]) {
    const rows = [historyRow('assistant', '同一句话', 11, { ...metadata, caller: 'main-window-message' }), direct];
    const latest = select(rows);
    assert.equal(latest.length, 2);
    assert.equal(latest[0].text, '');
    assert.deepEqual(latest[0].turn.items, []);
    assert.equal(latest[0].mainWindowReply.mainWindowMessage.answer, '同一句话');
    assert.equal(latest[0].mainWindowReply.mainWindowMessage.phase, 'unconfirmed');
    assert.equal(latest[1].text, '同一句话');
    assert.equal(latest[1].mainWindowReply, undefined);
    const combined = select([historyRow('system', '', 8, { type: 'conversation-flow', flow: receipt }), ...rows]);
    assert.equal(combined.length, 2);
    assert.equal(combined[0].id, latest[0].id);
    assert.equal(combined[0].mainWindowReply.mainWindowMessage.phase, 'done');
  }
  const unmarkedSide = historyRow('assistant', '副窗自己的回复', 13, { caller: 'main-window-reply' });
  assert.equal(select([unmarkedSide])[0].text, '副窗自己的回复');
});

test('live and saved background receipts preserve the original and open their turn by ID rather than arrival time', () => {
  const previous = turn([item('one', 10), item('two', 20)]);
  const target = { ...previous, id: 'next', turnId: 'next', text: '随后回复', turn: { ...previous.turn, id: 'next', startedAt: at(30), items: [item('three', 31)] } };
  const text = '收到后台消息', content = '第一行\n第二行';
  const event = { type: 'delivery', delivery: 'background', text, content, ts: at(15), turnId: 'next' };
  const live = applyAgentEvent({ messages: [previous] }, event);
  const saved = reconcileHistory([historyRow('system', text, 15, { type: 'delivery', delivery: 'background', content, executionTurnId: 'next' })], [], 'sample');
  assert.deepEqual(messageTimeline(live.messages), [previous], 'terminal already showed saved notes, but does not add a live receipt');
  assert.deepEqual(messageTimeline(saved), saved);
  for (const receipt of [live.messages[1], saved[0]]) {
    assert.equal(receipt.text, text);
    assert.equal(receipt.deliveryContent, content);
    assert.equal(receipt.executionTurnId, target.turn.id);
    assert.deepEqual(conversationMessageTimeline([previous, receipt], {}), [previous, receipt], 'when the owner is absent, do not guess');
    assert.deepEqual(conversationMessageTimeline([previous, receipt, target], {}), [previous, receipt, target]);
    const old = { ...receipt, executionTurnId: undefined };
    assert.deepEqual(shape(conversationMessageTimeline([previous, old, target], {})), [['one'], `system:${text}`, ['two'], 'assistant:随后回复']);
  }
});

test('a receipt written by onStart just after startedAt opens the turn without segmenting it', () => {
  const ts = at(9).replace('.000Z', '.004Z');
  const text = '收到后台消息', content = '原文';
  const live = applyAgentEvent({ messages: [] }, { type: 'delivery', delivery: 'background', text, content, turnId: 'turn-record', ts });
  const [saved] = reconcileHistory([{ role: 'system', content: text, ts,
    metadata: JSON.stringify({ type: 'delivery', delivery: 'background', content, executionTurnId: 'turn-record' }) }], [], 'sample');
  for (const items of [[], [item('first', 10), item('last', 20)]]) {
    const owner = turn(items);
    for (const receipt of [live.messages[0], saved]) {
      assert.deepEqual(conversationMessageTimeline([owner, receipt], {}), [receipt, owner]);
    }
  }
});

test('live background actions, compaction and closing lines open the turn their event names, as reopened history does', () => {
  const owner = turn([item('read', 10), item('write', 20)]);
  const task = { sessionId: 'session', taskId: 'task', runId: 'run', kind: 'bash' };
  const label = message => message.timelineSegment || message.turn
    ? message.turn.items.map(entry => entry.events ? entry.events.map(event => `task:${event.action}`).join('+') : entry.id)
    : message.backgroundTask ? `task:${message.backgroundTask.action}` : message.compaction ? 'compaction' : `flow:${message.flow.text}`;
  const placed = turnId => {
    const named = turnId ? { turnId } : {}, recorded = turnId ? { executionTurnId: turnId } : {};
    const live = [
      { type: 'background-task', action: 'started', ...task, status: 'running', ts: at(12), ...named },
      { type: 'compaction', phase: 'start', id: 'pass', reason: 'threshold', ts: at(14), ...named },
      { type: 'compaction', phase: 'end', id: 'pass', reason: 'threshold', ok: true, count: 1, startedAt: at(14), ts: at(15), ...named },
      { type: 'flow', turn: false, kind: 'progress', text: 'closing', ts: at(40), ...named },
      { type: 'background-task', action: 'finished', ...task, status: 'completed', ts: at(45), ...named },
    ].reduce(applyAgentEvent, { messages: [owner] }).messages;
    const saved = reconcileHistory([
      historyRow('system', '放出去', 12, { type: 'background-task', action: 'started', ...task, status: 'running', ...recorded }),
      historyRow('system', '', 14, { type: 'compaction', id: 'pass', reason: 'threshold', ok: true, count: 1, startedAt: at(14), endedAt: at(15), ...recorded }),
      historyRow('system', 'closing', 40, { sender: 'system', type: 'conversation-flow', flow: { kind: 'progress', text: 'closing', ts: at(40) }, ...recorded }),
      historyRow('system', '交回来了', 45, { type: 'background-task', action: 'finished', ...task, status: 'completed', ...recorded }),
    ], [], 'sample');
    assert.deepEqual(live.slice(1).map(message => message.executionTurnId), Array(4).fill(turnId));
    const shown = conversationMessageTimeline(live, {}).map(label);
    assert.deepEqual(shown, conversationMessageTimeline([owner, ...saved], {}).map(label), 'live and reopened history agree');
    return shown;
  };
  assert.deepEqual(placed('turn-record').at(-1), ['task:finished'], 'a previously recorded ownership id remains authoritative');
  assert.equal(placed(undefined).at(-1), 'task:finished', 'without an id the return stays outside, as before');
});

for (const finishFirst of [true, false]) test(`a completion ${finishFirst ? 'before' : 'after'} its wake starts opens the new turn, live and reopened`, () => {
  const previous = turn([item('old-read', 10), item('old-answer', 12, 'text')]);
  previous.turn.durationMs = 5000;
  const next = turn([item('new-read', 32), item('new-answer', 34, 'text')], {
    id: 'next', turnId: 'next', date: at(30), turn: { version: 1, id: 'next', startedAt: at(30), durationMs: 5000, items: [item('new-read', 32), item('new-answer', 34, 'text')] },
  });
  const second = finishFirst ? 25 : 31;
  const ownership = finishFirst ? {} : { turnId: 'next' };
  const event = { type: 'background-task', sessionId: 'session', taskId: 'task', runId: 'run', kind: 'pi', action: 'finished', status: 'completed', ts: at(second), ...ownership };
  const live = finishFirst
    ? [...applyAgentEvent({ messages: [previous] }, event).messages, next]
    : applyAgentEvent({ messages: [previous, next] }, event).messages;
  const saved = reconcileHistory([
    historyRow('assistant', '', 14, { turn: previous.turn }),
    historyRow('system', '交回来了', second, { ...event, ...(finishFirst ? {} : { executionTurnId: 'next' }) }),
    historyRow('assistant', '', 35, { turn: next.turn }),
  ], [], 'sample');
  for (const messages of [live, saved]) {
    const result = conversationMessageTimeline(messages);
    assert.equal(result.length, 3);
    assert.deepEqual(result[0].turn.items.map(entry => entry.id), ['old-read', 'old-answer']);
    assert.equal(result[1].backgroundTask.action, 'finished');
    assert.equal(result[2].turn.id, 'next');
    assert.equal(result.some(message => message.delivery === 'background'), false);
    assert.equal(result.filter(message => message.backgroundTask).length, 1);
  }
});

test('a completion after answer text but before turn closure folds into that turn rather than the next one', () => {
  const owner = turn([item('read', 10), item('answer', 12, 'text')]);
  owner.turn.durationMs = 10000;
  const next = turn([item('next-read', 22)], { id: 'next', turn: { version: 1, id: 'next', startedAt: at(21), durationMs: 3000, items: [item('next-read', 22)] } });
  const event = { type: 'background-task', action: 'finished', taskId: 'task', runId: 'run', kind: 'pi', status: 'completed', ts: at(15), turnId: owner.turn.id };
  const live = applyAgentEvent({ messages: [owner, next] }, event).messages;
  const saved = reconcileHistory([
    historyRow('assistant', '', 19, { turn: owner.turn }),
    historyRow('system', '交回来了', 15, { ...event, executionTurnId: owner.turn.id }),
    historyRow('assistant', '', 24, { turn: next.turn }),
  ], [], 'sample');
  for (const messages of [live, saved]) {
    const result = conversationMessageTimeline(messages);
    assert.equal(result.length, 2);
    assert.deepEqual(result[0].turn.items.map(entry => entry.id), ['read', 'answer', result[0].turn.items.at(-1).id]);
    assert.equal(result[0].turn.items.at(-1).events[0].taskId, 'task');
    assert.deepEqual(result[1].turn.items.map(entry => entry.id), ['next-read']);
    assert.equal(result.some(message => message.backgroundTask), false);
  }
});

for (const [name, placement, second, items] of [
  ['ordinary turn before its first output', 'turn', 31, []],
  ['idle completion at the previous closing millisecond', 'standalone', 14, [item('new-read', 32)]],
  ['awakened turn which already spoke', 'turn', 31, [item('new-answer', 31, 'text')]],
]) test(`recorded background placement: ${name}, live and reopened`, () => {
  const previous = turn([item('old-read', 10), item('old-answer', 12, 'text')]);
  previous.turn.durationMs = 5000;
  const next = turn(items, { id: 'next', turnId: 'next', date: at(30), phase: 'streaming',
    turn: { version: 1, id: 'next', startedAt: at(30), durationMs: 5000, items } });
  const named = placement === 'standalone' ? {} : { turnId: 'next' };
  const event = { type: 'background-task', action: 'finished', taskId: 'task', runId: 'run', kind: 'pi',
    status: 'completed', ts: at(second), backgroundPlacement: placement, ...named };
  const live = placement === 'standalone'
    ? [...applyAgentEvent({ messages: [previous] }, event).messages, next]
    : applyAgentEvent({ messages: [previous, next] }, event).messages;
  const saved = reconcileHistory([
    historyRow('assistant', '', 14, { turn: previous.turn }),
    historyRow('system', '交回来了', second, { ...event, ...(named.turnId ? { executionTurnId: named.turnId } : {}) }),
    historyRow('assistant', '', 35, { turn: next.turn }),
  ], [], 'sample');
  for (const messages of [live, saved]) {
    const recorded = messages.find(message => message.backgroundTask);
    assert.equal(recorded.backgroundPlacement, placement);
    const result = conversationMessageTimeline(messages, undefined, 'next');
    assert.deepEqual(result[0].turn.items, previous.turn.items);
    if (placement === 'standalone') {
      assert.equal(result.length, 3);
      assert.equal(result[1].backgroundTask.action, 'finished');
      assert.equal(result[2].turn.id, 'next');
    } else {
      assert.equal(result.length, 2);
      assert.equal(result[1].turn.id, 'next');
      assert.equal(result[1].turn.items.filter(entry => entry.type === 'background-action').length, 1);
      assert.equal(result.some(message => message.backgroundTask), false);
    }
  }
});

for (const backgroundPlacement of ['turn', 'opener']) test(`C-005: live ${backgroundPlacement} completion creates B before its first output and never moves`, () => {
  const waiting = [
    { type: 'state', state: 'busy' },
    { type: 'activity', phase: 'waiting_model', turnId: 'B' },
  ].reduce(roomEvent, { ...emptyRoom('sample'), state: 'idle', messages: [row('prompt-B', 30, { role: 'user', text: 'B' })] });
  assert.equal(waiting.active, null);
  const completed = roomEvent(waiting, { type: 'background-task', action: 'finished', backgroundPlacement,
    taskId: 'task-A', runId: 'run-A', sessionId: 'session', kind: 'pi', status: 'completed', turnId: 'B', ts: at(31) });
  const first = conversationMessageTimeline(completed.messages, undefined, completed.active);
  const owner = first.find(message => message.turn?.id === 'B');
  assert.ok(owner, 'the real live consumer must create B without a prebuilt assistant message');
  assert.equal(completed.activity.phase, 'waiting_model');
  assert.equal(completed.active, owner.id);
  const finish = completed.messages.find(message => message.backgroundTask?.action === 'finished');
  assert.deepEqual(first.map(message => message.id), backgroundPlacement === 'turn'
    ? ['prompt-B', owner.id] : ['prompt-B', finish.id, owner.id]);
  assert.deepEqual(owner.turn.items.map(entry => entry.type), backgroundPlacement === 'turn' ? ['background-action'] : []);
  const output = roomEvent(completed, { type: 'chunk', turnId: 'B', text: 'B first output', ts: at(33) });
  const after = conversationMessageTimeline(output.messages, undefined, output.active);
  assert.deepEqual(after.map(message => message.id), first.map(message => message.id));
  assert.equal(after.find(message => message.turn?.id === 'B').text, 'B first output');
  assert.deepEqual(after.find(message => message.turn?.id === 'B').turn.items.map(entry => entry.type),
    backgroundPlacement === 'turn' ? ['background-action', 'text'] : ['text']);
  assert.equal(output.messages.find(message => message.backgroundTask?.action === 'finished').id, finish.id);
});

test('refreshing history beside a live closing line gives its turn only to that line, even when an older hint says the same words', () => {
  const flowRow = (text, second, values = {}) => historyRow('system', text, second,
    { sender: 'system', type: 'conversation-flow', flow: { kind: 'progress', text, ts: at(second), turn: false }, ...values });
  const rows = [flowRow('replied in group', 5), flowRow('replied in group', 40, { executionTurnId: 'turn-record' })];
  const live = applyAgentEvent({ messages: [turn([item('read', 10)])] },
    { type: 'flow', turn: false, kind: 'progress', text: 'replied in group', ts: at(40), turnId: 'turn-record' }).messages;
  const flows = messages => messages.filter(message => message.flow).map(message => [message.flow.text, message.executionTurnId]);
  const refreshed = flows(reconcileHistory(rows, live, 'sample'));
  assert.deepEqual(refreshed, [['replied in group', undefined], ['replied in group', 'turn-record']]);
  assert.deepEqual(refreshed, flows(reconcileHistory(rows, [], 'sample')), 'same as an empty window reread');
});

test('a turn:false line sent again under the same id keeps one row and takes the turn the second copy names', () => {
  const first = applyAgentEvent({ messages: [] }, { type: 'flow', turn: false, id: 'relay:received', kind: 'progress', text: 'received', ts: at(5) });
  assert.equal(first.messages[0].executionTurnId, undefined);
  const named = applyAgentEvent(first, { type: 'flow', turn: false, id: 'relay:received', kind: 'progress', text: 'received', ts: at(5), turnId: 'turn-record' });
  assert.equal(named.messages.length, 1);
  assert.equal(named.messages[0].id, first.messages[0].id);
  assert.equal(named.messages[0].executionTurnId, 'turn-record');
});

test('old Claude and Pi interjections recorded on A split A at typing time, not another overlapping turn', () => {
  const owner = turn([item('one', 10), item('two', 20)]);
  const overlapping = turn([item('other-first', 14), item('other-last', 19)], {
    id: 'other', turn: { ...owner.turn, id: 'other', startedAt: at(13), items: [item('other-first', 14), item('other-last', 19)] },
  });
  const [opening, oldClaude, pi] = reconcileHistory([
    historyRow('user', 'A 的开头', 8, { executionTurnId: 'turn-record' }),
    historyRow('user', '旧 Claude 插话', 15, { interjection: 'delivered', executionTurnId: 'turn-record' }),
    historyRow('user', 'Pi 当轮插话', 14, { interjection: 'delivered', executionTurnId: 'turn-record' }),
  ], [], 'sample');
  const result = conversationMessageTimeline([opening, oldClaude, pi, owner, overlapping], {});
  assert.deepEqual(result.slice(0, -1).map(message => message.turn?.items.map(entry => entry.id) ?? message.text),
    ['A 的开头', ['one'], 'Pi 当轮插话', '旧 Claude 插话', ['two']]);
  assert.equal(result.at(-1), overlapping);
  assert.deepEqual(segments(result).map(message => [message.timelineSegment.final, message.attachments.length]), [[false, 0], [true, 1]]);
});

test('a Pi interjection splits the live turn using process event time, not local receipt time', () => {
  const open = { id: 'sample', messages: [] };
  const first = applyAgentEvent(open, { type: 'chunk', turnId: 'active', text: '前半', ts: at(10) });
  const between = row('插话', 15, { role: 'user', executionTurnId: 'active' });
  const endedText = applyAgentEvent(first, { type: 'text:end', turnId: 'active', ts: at(12) });
  const live = applyAgentEvent(endedText, { type: 'chunk', turnId: 'active', text: '后半', ts: at(20) });
  const result = conversationMessageTimeline([...live.messages, between], {}, live.active);
  assert.deepEqual(result.map(message => message.turn?.items.map(entry => entry.text) ?? message.text), [['前半'], '插话', ['后半']]);
});

test('a private message sent during the previous turn opens the follow-up turn recorded by the server', () => {
  const previous = turn([item('one', 10), item('two', 20)]);
  const followup = { ...previous, id: 'followup', turnId: 'followup', date: at(30), turn: { ...previous.turn, id: 'followup', startedAt: at(30), items: [item('followup-body', 31)] } };
  const [interjection] = reconcileHistory([historyRow('user', '插话', 15, { interjection: 'delivered', executionTurnId: 'followup' })], [], 'sample');
  assert.deepEqual(conversationMessageTimeline([interjection, previous, followup], {}), [previous, interjection, followup]);
});

test('rows before a turn or after its last item do not cut it', () => {
  const before = row('before', 8), after = row('after', 21), original = turn([item('one', 10), item('two', 20)]);
  const result = messageTimeline([before, original, after]);
  assert.deepEqual(result, [before, original, after]);
});

test('two middle rows create three segments in timestamp order', () => {
  const result = messageTimeline([turn([item('one', 10), item('two', 20), item('three', 30)]), row('late', 25), row('early', 15)]);
  assert.deepEqual(result.map(message => message.id), ['turn:timeline:0', 'early', 'turn:timeline:1', 'late', 'turn:timeline:2']);
  assert.deepEqual(segments(result).map(message => message.turn.items.map(entry => entry.id)), [['one'], ['two'], ['three']]);
});

test('turn items never reorder when a later item carries an earlier timestamp', () => {
  const sourceTurn = turn([item('one', 10), item('two', 30), item('three', 20)]);
  const result = messageTimeline([sourceTurn, row('middle', 15)]);
  assert.deepEqual(segments(result).map(message => message.turn.items.map(entry => entry.id)), [['one'], ['two', 'three']]);
  const afterLaterClock = messageTimeline([sourceTurn, row('after-later-clock', 25)]);
  assert.deepEqual(segments(afterLaterClock).map(message => message.turn.items.map(entry => entry.id)), [['one'], ['two', 'three']]);
  assert.deepEqual(afterLaterClock.map(message => message.id), ['turn:timeline:0', 'after-later-clock', 'turn:timeline:1']);
});

test('an outside row tied with an item is placed before that item', () => {
  const result = messageTimeline([turn([item('one', 10), item('two', 20)]), row('same', 20)]);
  assert.deepEqual(result.map(message => message.id), ['turn:timeline:0', 'same', 'turn:timeline:1']);
  assert.deepEqual(result.at(-1).turn.items.map(entry => entry.id), ['two']);
  const tiedWithFirst = messageTimeline([turn([item('one', 10), item('two', 20)]), row('same-first', 10)]);
  assert.deepEqual(tiedWithFirst.map(message => message.id), ['same-first', 'turn:timeline:0']);
  assert.equal(tiedWithFirst[1].timelineSegment.continuation, false);
});

test('wash results follow already present same-millisecond items while ordinary rows still precede them', () => {
  const earlier = turn([item('reply', 10, 'text')]);
  const result = row('wash', 10, { washResult: { phase: 'skipped' } });
  assert.deepEqual(messageTimeline([earlier, result]), [earlier, result]);
  const normal = row('ordinary', 10, { role: 'user' });
  assert.deepEqual(messageTimeline([earlier, normal]).map(message => message.id), ['ordinary', 'turn:timeline:0']);
  const growing = turn([item('reply', 10, 'text'), item('later', 11, 'text')]);
  assert.deepEqual(shape(messageTimeline([growing, result])), [['reply'], 'system:wash', ['later']]);
  assert.equal(messageTimeline([result, earlier])[0], result);
});

test('a user interjection is placed at its own time inside the active turn', () => {
  const result = messageTimeline([turn([item('one', 10), item('two', 20)]), row('you', 15, { role: 'user' })]);
  assert.equal(result[1].role, 'user');
  assert.equal(result[1].id, 'you');
});

test('new running work grows in the final segment after an inserted row', () => {
  const outside = row('you', 15, { role: 'user' });
  const running = turn([item('one', 10), item('two', 20)], { phase: 'streaming' });
  let result = messageTimeline([running, outside]);
  assert.deepEqual(result.at(-1).turn.items.map(entry => entry.id), ['two']);
  result = messageTimeline([{ ...running, turn: { ...running.turn, items: [...running.turn.items, item('new-tool', 30)] } }, outside]);
  assert.deepEqual(result.at(-1).turn.items.map(entry => entry.id), ['two', 'new-tool']);
  assert.equal(result.at(-1).timelineSegment.final, true);
});

test('ordinary projection folds only the background actions in the recorded turn, in event order', () => {
  const action = (id, second, phase, status) => row(id, second, { backgroundTask: { taskId: id, sessionId: 'session', action: phase, status } });
  const input = [action('earlier', 3, 'started', 'running'), turn([item('read', 10), item('write', 20)]),
    action('second', 13, 'started', 'running'), action('first', 12, 'started', 'running'), row('interjection', 14, { role: 'user' }),
    action('failed', 15, 'finished', 'failed'), action('stopped', 22, 'finished', 'stopped'), action('later', 40, 'finished', 'failed')];
  const ordinary = conversationMessageTimeline(input);
  assert.deepEqual(shape(ordinary), ['system:earlier', ['read', 'first'], 'user:interjection', ['failed', 'write', 'stopped'], 'system:later']);
  assert.deepEqual(ordinary[1].turn.items[1].events.map(event => event.taskId), ['first', 'second']);
  assert.equal(ordinary[1].turn.items[1].status, undefined, 'historical starts must not become current activity');
  assert.equal(ordinary[3].turn.items[0].events[0], input[5].backgroundTask);
  assert.equal(ordinary[3].turn.items.at(-1).events[0].status, 'stopped');
  assert.deepEqual(input[1].turn.items.map(item => item.id), ['read', 'write']);
  assert.deepEqual(shape(messageTimeline(input)), ['system:earlier', ['read'], 'system:first', 'system:second', 'user:interjection', 'system:failed', ['write'], 'system:stopped', 'system:later']);
});

test('an in-turn finish cannot jump ahead of a delivery after the last tool, live or reopened', () => {
  const done = { ...turn([item('read', 11)]).turn, startedAt: at(10), durationMs: 4000 };
  const deliveryEvent = (text, ts) => ({ type: 'delivery', delivery: 'group', text, ts });
  const chat = deliveryEvent('group delivery', at(12));
  const failure = { type: 'background-task', taskId: 'b', runId: 'b1', sessionId: 'session', action: 'finished', status: 'failed', ts: at(13) };
  const later = deliveryEvent('later delivery', at(15));
  const live = [chat, failure].reduce(applyAgentEvent, replaceTurnSnapshot({ id: 'pi', messages: [] }, {
    ...done, durationMs: 0, items: [{ ...done.items[0], status: 'running' }],
  }));
  const closed = [{ type: 'reply', turn: done, ts: at(14) }, later].reduce(applyAgentEvent, live);
  const history = reconcileHistory([
    historyRow('system', chat.text, 12, chat),
    historyRow('system', '', 13, failure),
    historyRow('assistant', '', 14, { turn: done }),
    historyRow('system', later.text, 15, later),
  ], [], 'pi');
  for (const [messages, active, lastText] of [[live.messages, live.active], [closed.messages, closed.active, later.text], [history, null, later.text]]) {
    const [first, delivery, tail, last] = conversationMessageTimeline(messages, undefined, active);
    assert.deepEqual(first?.turn?.items.map(entry => entry.id), ['read']);
    assert.equal(delivery?.text, chat.text);
    assert.equal(tail?.timelineSegment?.continuation, true);
    assert.equal(tail?.timelineSegment?.final, true);
    assert.deepEqual(tail.turn.items.map(entry => [entry.type, entry.events[0].taskId, entry.events[0].status]), [['background-action', 'b', 'failed']]);
    assert.equal(last?.text, lastText);
  }
  assert.deepEqual(messageTimeline(live.messages), live.messages);
  assert.deepEqual(messageTimeline(closed.messages), closed.messages);
  const withoutAction = closed.messages.filter(message => !message.backgroundTask);
  assert.deepEqual(conversationMessageTimeline(withoutAction), withoutAction);
});

test('tail separators retain source order on a tie and do not group starts across a delivery', () => {
  const original = turn([item('read', 10)]);
  const action = id => row(id, 12, { backgroundTask: { taskId: id, sessionId: 'session', action: 'started', status: 'running' } });
  const wash = row('wash', 10, { washResult: { phase: 'skipped' } });
  const middle = row('middle', 12, { delivery: 'group' }), after = row('after', 12, { delivery: 'group' });
  const result = conversationMessageTimeline([original, wash, action('a'), middle, action('b'), after]);
  assert.deepEqual(shape(result), [['read'], 'system:wash', ['a'], 'system:middle', ['b'], 'system:after']);
  assert.equal(result[2].turn.items[0].events.length, 1);
  assert.equal(result[4].turn.items[0].events.length, 1);
});

test('a live background event attaches to the active turn without replacing its message identity', () => {
  const live = turn([item('read', 10)], { phase: 'streaming' });
  const event = row('launch', 45, { backgroundTask: { action: 'started', status: 'running' } });
  const output = conversationMessageTimeline([live, event], undefined, live.id);
  assert.deepEqual(output.map(row => row.id), [live.id]);
  assert.deepEqual(output[0].turn.items.map(item => item.id), ['read', event.id]);
  assert.equal(output[0].timelineSegment, undefined);
  assert.deepEqual(conversationMessageTimeline([live, event], undefined, 'other'), [live, event]);
});

test('an unreadable row time keeps its original list position', () => {
  const broken = { id: 'broken', role: 'system', text: 'broken', date: 'not-a-time' };
  const original = turn([item('one', 10), item('two', 20)]);
  assert.deepEqual(messageTimeline([original, broken]), [original, broken]);
});

test('cold history, history refresh, and catch-up produce the same middle split as live order', () => {
  const sourceTurn = turn([item('one', 10), item('two', 20)]);
  const middle = row('middle', 15, { role: 'user' });
  const expected = [['one'], 'user:middle', ['two']];
  assert.deepEqual(shape(messageTimeline([sourceTurn, middle])), expected);

  const rows = [
    historyRow('user', 'middle', 15),
    historyRow('assistant', 'answer', 31, { turn: sourceTurn.turn }),
  ];
  const cold = reconcileHistory(rows, [], 'pi');
  assert.deepEqual(shape(messageTimeline(cold)), expected);

  const refreshed = reconcileHistory(rows, [sourceTurn, middle], 'pi');
  assert.deepEqual(shape(messageTimeline(refreshed)), expected);

  const caughtUp = replaceTurnSnapshot({ id: 'pi', active: null, messages: [middle] }, sourceTurn.turn);
  assert.deepEqual(shape(messageTimeline(caughtUp.messages)), expected);
});

test('reopened field rows keep the interjection and compaction between the real turn segments', () => {
  const rows = [
    {
      content: '请先思考，再运行一个慢工具。',
      metadata: JSON.stringify({ dm: true, clientMessageId: '15b3bb9f-b2d5-428b-aa75-95a78137b6c3', localSessionId: '3ce72899-459d-40c4-8d43-ac4cfcc0d8ca' }),
      ts: '2026-10-23T16:46:44.640Z', role: 'user',
    },
    {
      content: 'session-separator',
      metadata: JSON.stringify({ type: 'session-start', localSessionId: '3ce72899-459d-40c4-8d43-ac4cfcc0d8ca', sessionNumber: 1 }),
      ts: '2026-10-23T16:46:44.698Z', role: 'system',
    },
    {
      content: '请压缩一次，再继续。',
      metadata: JSON.stringify({ dm: true, clientMessageId: 'f6624860-9e4a-4ea6-8ef2-6cacc0017f54', interjection: 'delivered', localSessionId: '3ce72899-459d-40c4-8d43-ac4cfcc0d8ca' }),
      ts: '2026-10-23T16:47:06.268Z', role: 'user',
    },
    {
      content: '压缩完 · 第 1 次',
      metadata: JSON.stringify({ sender: 'system', type: 'compaction', id: 'f6ea77d1-2e49-43cb-b8fe-4e42230592cf', ok: true, count: 1, reason: 'manual', tokensBefore: 12345, tokensAfter: 4321, startedAt: '2026-10-23T16:47:06.521Z', endedAt: '2026-10-23T16:47:07.072Z', localSessionId: '3ce72899-459d-40c4-8d43-ac4cfcc0d8ca' }),
      ts: '2026-10-23T16:47:06.521Z', role: 'system',
    },
    {
      content: '开始处理。压缩后继续回答：结果是 42。',
      metadata: JSON.stringify({ sender: 'timeline-live', caller: 'dm', turn: {
        version: 1, id: 'e178089b-c1e2-458c-aabc-12403225abbc', startedAt: '2026-10-23T16:46:44.699Z',
        items: [
          { type: 'thought', id: 'thought-1', text: '先分析请求，再运行慢工具。', status: 'done', startedAt: '2026-10-23T16:46:44.951Z', effort: '', durationMs: 500 },
          { type: 'text', id: 'text-1', text: '开始处理。', startedAt: '2026-10-23T16:46:45.601Z', durationMs: 200 },
          { type: 'tool', id: 'slow-tool', name: 'bash', status: 'done', startedAt: '2026-10-23T16:46:45.801Z', input: '{"command":"sleep 8; printf 42"}', output: '慢工具完成：42\n', durationMs: 21820 },
          { type: 'text', id: 'text-2', text: '开始处理。压缩后继续回答：结果是 42。', startedAt: '2026-10-23T16:47:07.871Z', durationMs: 250 },
        ],
        durationMs: 23622, incomplete: false,
      }, localSessionId: '3ce72899-459d-40c4-8d43-ac4cfcc0d8ca' }),
      ts: '2026-10-23T16:47:08.322Z', role: 'assistant',
    },
  ];
  const result = messageTimeline(reconcileHistory(rows, [], 'timeline'));
  assert.deepEqual(shape(result), [
    'user:请先思考，再运行一个慢工具。', 'system:#1 · 新会话', ['thought-1', 'text-1', 'slow-tool'],
    'user:请压缩一次，再继续。', 'system:', ['text-2'],
  ]);
  assert.equal(result[4].compaction.id, 'f6ea77d1-2e49-43cb-b8fe-4e42230592cf');
});

test('a streamed reply and a sent message keep their screen ids when history first claims them, and on every reread', () => {
  const record = turn([item('tool', 10), { ...item('reply', 11, 'text'), text: '长回复' }]).turn;
  const reply = replaceTurnSnapshot({ id: 'main', messages: [] }, record).messages[0];
  const sent = { id: 'local-send', role: 'user', text: '发出去的话', date: at(8), clientMessageId: 'c1', optimistic: true };
  const rows = [
    { id: 41, ...historyRow('user', '发出去的话', 8, { clientMessageId: 'c1' }) },
    { id: 42, ...historyRow('assistant', '长回复', 9, { turn: record }) },
  ];
  const first = reconcileHistory(rows, [sent, reply], 'main');
  assert.deepEqual(first.map(message => message.id), ['local-send', reply.id]);
  assert.deepEqual(first.map(message => message.rowId), [41, 42]);
  const again = reconcileHistory(rows, first, 'main');
  assert.deepEqual(again.map(message => message.id), ['local-send', reply.id]);
  const sources = messages => messageTimeline(messages).map(message => message.timelineSegment?.sourceId ?? message.id);
  assert.deepEqual(sources(first), sources([sent, reply]));
});
