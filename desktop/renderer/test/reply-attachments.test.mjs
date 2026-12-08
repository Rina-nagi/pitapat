import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAgentEvent, historyMessages, reconcileHistory } from '../src/messages.js';

const image = path => ({ name: 'reply.png', type: 'image/png', size: 123, path });
const room = () => ({ id: 'fixture', state: 'busy', messages: [], active: null });
const savedReply = (message, attachments = message.attachments) => ({
  role: 'assistant', content: message.text, ts: message.date,
  metadata: JSON.stringify({ sender: 'fixture', attachments }),
});

test('reply attaches images immediately to the streaming message and keeps tool traces', () => {
  let live = applyAgentEvent(room(), { type: 'chunk', text: 'Here' });
  live = applyAgentEvent(live, { type: 'tool', phase: 'start', id: 'draw', name: 'Draw' });
  live = applyAgentEvent(live, { type: 'tool', phase: 'end', id: 'draw', output: 'ready' });
  const id = live.active;
  const done = applyAgentEvent(live, { type: 'reply', text: 'Here is the picture', attachments: [image('/one'), image('/two')] });
  assert.equal(done.messages.length, 1);
  assert.equal(done.messages[0].id, id);
  assert.deepEqual(done.messages[0].attachments, [image('/one'), image('/two')]);
  assert.equal(done.messages[0].text, 'Here is the picture');
  assert.equal(done.messages[0].traces[0].status, 'done');
  assert.equal(done.active, null);
});

test('image-only reply is retained, including an explicit empty final text after a streamed draft', () => {
  for (const initial of [room(), applyAgentEvent(room(), { type: 'chunk', text: 'Draft text' })]) {
    const done = applyAgentEvent(initial, { type: 'reply', text: '', attachments: [image('/one')] });
    assert.equal(done.messages.length, 1);
    assert.equal(done.messages[0].text, '');
    assert.deepEqual(done.messages[0].attachments, [image('/one')]);
    assert.equal(done.messages[0].phase, 'done');
  }
});

test('persisted image reply reconciles once and preserves traces through repeated history loads', () => {
  for (const text of ['', 'Picture']) {
    let live = applyAgentEvent(room(), { type: 'tool', phase: 'start', id: 'draw', name: 'Draw' });
    live = applyAgentEvent(live, { type: 'tool', phase: 'end', id: 'draw', output: 'ready' });
    live = applyAgentEvent(live, { type: 'reply', text, attachments: [image('/one')] });
    const rows = [savedReply(live.messages[0], [image('/one')])];
    const reconciled = reconcileHistory(rows, live.messages, 'fixture');
    assert.equal(reconciled.length, 1);
    assert.deepEqual(reconciled[0].traces, live.messages[0].traces);
    assert.deepEqual(reconcileHistory(rows, reconciled, 'fixture'), reconciled);
  }
});

test('different image-only replies remain separate when text and timestamps are identical', () => {
  const one = applyAgentEvent(room(), { type: 'reply', text: '', attachments: [image('/one')] }).messages[0];
  const two = { ...applyAgentEvent(room(), { type: 'reply', text: '', attachments: [image('/two')] }).messages[0], date: one.date };
  const rows = [savedReply(one, [image('/one')]), savedReply(two, [image('/two')])];
  const reconciled = reconcileHistory(rows, [one, two], 'fixture');
  assert.equal(reconciled.length, 2);
  assert.deepEqual(reconciled.map(message => message.attachments[0].path), ['/one', '/two']);
});

test('live and history normalize malformed attachment metadata identically', () => {
  const files = [null, 'bad', { ...image('/one'), size: '123' }, { name: 'missing' }, { ...image('/good'), extra: 'ignored' }];
  const done = applyAgentEvent(room(), { type: 'reply', text: 'Still readable', attachments: files });
  const history = historyMessages([savedReply(done.messages[0], files)], 'fixture');
  assert.deepEqual(done.messages[0].attachments, [image('/good')]);
  assert.deepEqual(done.messages[0].attachments, history[0].attachments);
  for (const attachments of [null, {}, 'bad']) {
    assert.deepEqual(applyAgentEvent(room(), { type: 'reply', text: 'Text', attachments }).messages[0].attachments, []);
  }
});

test('live and history keep only pairs of positive integer image dimensions without changing message identity', () => {
  const sized = { ...image('/sized'), width: 640, height: 480 };
  const invalid = [{ width: 640 }, { height: 480 }, { width: 0, height: 480 }, { width: 640, height: -1 }, { width: 640, height: 1.5 }, { width: '640', height: 480 }];
  const files = [sized, ...invalid.map((dimensions, index) => ({ ...image(`/bad-${index}`), ...dimensions }))];
  const expected = [sized, ...invalid.map((_, index) => image(`/bad-${index}`))];
  const live = applyAgentEvent(room(), { type: 'reply', text: 'Picture', attachments: files }).messages;
  const rows = [savedReply(live[0], files)];
  assert.deepEqual(live[0].attachments, expected);
  assert.deepEqual(historyMessages(rows, 'fixture')[0].attachments, expected);
  const unpacked = historyMessages([savedReply(live[0], expected.map(({ path }) => image(path)))], 'fixture');
  assert.equal(reconcileHistory(rows, unpacked, 'fixture').length, 1);
});

test('reply without attachments preserves existing text-only fallback and shape', () => {
  const live = applyAgentEvent(room(), { type: 'chunk', text: 'Keep this partial text' });
  const done = applyAgentEvent(live, { type: 'reply', text: '' });
  assert.equal(done.messages[0].text, 'Keep this partial text');
  assert.equal(Object.hasOwn(done.messages[0], 'attachments'), false);
  assert.equal(done.messages[0].phase, 'done');
  assert.equal(done.active, null);
});
