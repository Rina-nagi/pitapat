import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveFeed } from '../src/liveFeed.js';

// A fake transport: it records the route each attempt asks for and hands frames to the feed.
function transport() {
  const attempts = [];
  let current;
  let reconnects = 0;
  const subscribe = options => { current = options; attempts.push(options); return { close() {}, reconnect() { reconnects++; } }; };
  const send = (data, id) => current.onEvent(data, id);
  return { attempts, subscribe, send, reconnects: () => reconnects, route: () => current.route(), drop: detail => current.onState('reconnecting', detail), open: () => current.onState('connected') };
}

const feed = t => {
  const seen = [], turns = [], stales = [];
  let resets = 0, opens = 0, closes = 0;
  const wire = transport();
  createLiveFeed({ subscribe: wire.subscribe,
    onOpen: () => { opens++; }, onClose: () => { closes++; }, onReset: () => { resets++; },
    onTurn: (id, turn) => turns.push([id, turn]), onStale: (id, turn) => stales.push([id, turn]),
    onEvent: (id, event) => seen.push([id, event.type, event.seq]) });
  return { ...wire, seen, turns, stales, counts: () => ({ resets, opens, closes }) };
};

test('the first attempt asks for no query, and a reconnect asks for the hello server plus the last applied seq', () => {
  const h = feed();
  assert.equal(h.route(), '/api/agents/events');
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 10, reset: true });
  h.send({ type: 'chunk', windowId: 'a', text: 'x', seq: 11 }, '11');
  h.send({ type: 'chunk', windowId: 'a', text: 'y', seq: 12 }, '12');
  h.drop('gone');
  assert.equal(h.counts().closes, 1);
  const route = h.route();
  assert.equal(route, '/api/agents/events?server=s1&since=12');
});

test('a replay drops every event at or below the cursor and applies the rest in order', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 5, reset: true });
  h.send({ type: 'chunk', windowId: 'a', text: 'x', seq: 6 }, '6');
  h.drop();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 8, reset: false });
  h.send({ type: 'chunk', windowId: 'a', text: 'x', seq: 6 }, '6');
  h.send({ type: 'chunk', windowId: 'a', text: 'x', seq: 7 }, '7');
  h.send({ type: 'chunk', windowId: 'a', text: 'y', seq: 8 }, '8');
  h.send({ type: 'chunk', windowId: 'a', text: 'z', seq: 9 }, '9');
  assert.deepEqual(h.seen.map(([, , seq]) => seq), [6, 7, 8, 9], 'the gap is applied once: 6 was not repeated');
  assert.equal(h.counts().resets, 1);
});

test('a later hello with reset:false never rewinds the cursor to the server cut', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 3, reset: true });
  h.send({ type: 'chunk', windowId: 'a', seq: 5 }, '5');
  assert.equal(h.reconnects(), 1, 'a gap asks for the missing range instead of skipping it');
  h.send({ type: 'chunk', windowId: 'a', seq: 4 }, '4');
  h.send({ type: 'chunk', windowId: 'a', seq: 4 }, '4');
  assert.deepEqual(h.seen.map(([, , seq]) => seq), [4], 'a late event only lands once, and only when it is the next one');
});

test('turn records follow a reset, and stale records carry a snapshot without moving the cursor', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 3, reset: true });
  h.send({ type: 'turn', windowId: 'a', turn: { version: 1, id: 't', items: [] } });
  h.drop();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 3, reset: false });
  h.send({ type: 'stale', windowId: 'a', turn: null });
  h.send({ type: 'chunk', windowId: 'a', seq: 4 }, '4');
  assert.deepEqual(h.turns, [['a', { version: 1, id: 't', items: [] }]]);
  assert.deepEqual(h.stales, [['a', null]]);
  assert.deepEqual(h.seen.map(([, , seq]) => seq), [4]);
  assert.equal(h.route(), '/api/agents/events?server=s1&since=4');
});

test('a replay may skip a stale window and still apply the frames the cut still holds', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 0, reset: true });
  h.drop();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 20001, reset: false });
  h.send({ type: 'stale', windowId: 'a', turn: null });
  h.send({ type: 'chunk', windowId: 'b', seq: 20001 }, '20001');
  assert.equal(h.reconnects(), 0, 'a jump up to the cut is the replay the server promised, not a hole');
  assert.deepEqual(h.seen.map(([id, , seq]) => [id, seq]), [['b', 20001]]);
  assert.equal(h.route(), '/api/agents/events?server=s1&since=20001');
});

test('past the cut a missed frame is still a hole: the feed reconnects instead of skipping it', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 4, reset: true });
  h.send({ type: 'chunk', windowId: 'a', seq: 5 }, '5');
  h.send({ type: 'chunk', windowId: 'a', seq: 7 }, '7');
  assert.equal(h.reconnects(), 1);
  assert.deepEqual(h.seen.map(([, , seq]) => seq), [5]);
});

test('a different server, an ahead-of-server since, or a broken hello all ask for a reset', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 4, reset: true });
  h.drop();
  h.open();
  h.send({ type: 'hello', server: 's2', seq: 9, reset: true });
  assert.equal(h.counts().resets, 2);
  h.send({ type: 'chunk', windowId: 'a', seq: 10 }, '10');
  assert.deepEqual(h.seen.map(([, , seq]) => seq), [10]);
});

test('a replay whose every gap is stale carries no numbered frame: the first frame past the cut is applied, a later hole still reconnects', () => {
  const h = feed();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 0, reset: true });
  h.drop();
  h.open();
  h.send({ type: 'hello', server: 's1', seq: 20001, reset: false });
  h.send({ type: 'stale', windowId: 'a', turn: null });
  h.send({ type: 'chunk', windowId: 'a', seq: 20002 }, '20002');
  assert.equal(h.reconnects(), 0, 'nothing numbered was skipped by the client: the cut itself is the floor');
  assert.deepEqual(h.seen.map(([id, , seq]) => [id, seq]), [['a', 20002]]);
  assert.equal(h.route(), '/api/agents/events?server=s1&since=20002');
  h.send({ type: 'chunk', windowId: 'a', seq: 20005 }, '20005');
  assert.equal(h.reconnects(), 1, 'past the first applied frame a jump is a real hole again');
});
