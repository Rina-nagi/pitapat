import test from 'node:test';
import assert from 'node:assert/strict';
import { load, mountHook, settled, require } from './dom-harness.mjs';

const React = require('react');
const { createCallStore, reduceCall, phaseOf } = load('call/callStore.js', '*');
const useCallRetract = load('call/useCallRetract.js');
const route = tail => `/api/agent/a%201/${tail}`;
const supportRoute = route(`rounds?from=${Number.MAX_SAFE_INTEGER}&limit=1`);
const asked = (id, messageId) => ({ type: 'turn', turn: { id, side: 'me', text: `问 ${id}`, messageId } });
const answered = id => ({ type: 'turn', turn: { id, side: 'agent', text: `答 ${id}` } });

function useStoreRetract({ store, ...rest }) {
  const state = React.useSyncExternalStore(store.subscribe, store.get);
  return useCallRetract({ ...rest, store, state, phase: phaseOf(state) });
}

async function call(t, { support = { rounds: [] }, round = { messageId: 'm2', after: 1 }, retractError = null } = {}) {
  const calls = [], intents = [], notices = [];
  const store = createCallStore();
  store.onIntent(intent => intents.push(intent));
  for (const event of [asked('t1', 'm1'), answered('t2'), asked('t3', 'm2'), answered('t4'), { type: 'phase', phase: 'listen' }]) store.feed(event);
  const client = {
    async api(path, options = {}) {
      calls.push([options.method ?? 'GET', path, options.body]);
      if (path === supportRoute) return support;
      if (path === route('rounds?messageId=m2')) return { round };
      if (path === route('rounds/retract') && retractError) throw retractError;
      return { ok: true };
    },
  };
  const hook = await mountHook(useStoreRetract, { client, agentId: 'a 1', store, onNotice: text => notices.push(text) });
  await settled();
  t.after(() => hook.unmount());
  const feed = event => settled(() => store.feed(event));
  const act = name => settled(() => hook.current[name]());
  return { calls, intents, notices, store, hook, feed, act, posts: () => calls.filter(([method]) => method === 'POST') };
}

test('retract while a round runs: stop speaking, abort the round, then ask before deleting', async t => {
  const c = await call(t);
  await c.feed({ type: 'running', running: true });
  assert.equal(c.hook.current.shown, true);
  assert.equal(c.hook.current.disabled, false);
  await c.act('press');
  assert.deepEqual(c.intents, [{ type: 'stop' }]);
  assert.deepEqual(c.calls.slice(1).map(([method, path]) => `${method} ${path}`), [`POST ${route('abort')}`, `GET ${route('rounds?messageId=m2')}`]);
  assert.deepEqual(c.hook.current.confirm, { messageId: 'm2', after: 1 });

  await c.act('retract');
  assert.deepEqual(c.posts().at(-1), ['POST', route('rounds/retract'), { messageId: 'm2' }]);
  assert.deepEqual(c.store.get().turns.map(turn => turn.id), ['t1', 't2']);
  assert.deepEqual(c.intents.at(-1), { type: 'retracted', messageId: 'm2' });
  assert.equal(c.hook.current.confirm, null);
  assert.deepEqual(c.notices, []);
});

test('retract while speaking but idle stops speaking without aborting', async t => {
  const c = await call(t);
  await c.feed({ type: 'phase', phase: 'speak' });
  await c.act('press');
  assert.deepEqual(c.intents, [{ type: 'stop' }]);
  assert.equal(c.posts().length, 0);
  assert.deepEqual(c.hook.current.confirm, { messageId: 'm2', after: 1 });
});

test('cancel keeps the call where it was', async t => {
  const c = await call(t);
  await c.act('press');
  await c.act('cancel');
  assert.equal(c.hook.current.confirm, null);
  assert.equal(c.posts().length, 0);
  assert.equal(c.store.get().turns.length, 4);
  assert.deepEqual(c.intents, []);
});

test('a round that cannot be retracted yet or fails to delete shows a notice and no dialog', async t => {
  const busy = await call(t, { round: null });
  await busy.act('press');
  assert.equal(busy.hook.current.confirm, null);
  assert.deepEqual(busy.notices, ['这一轮现在撤不了，等它停下再试。']);

  const broken = await call(t, { retractError: new Error('连不上这台电脑的后台：断了') });
  await broken.act('press');
  await broken.act('retract');
  assert.equal(broken.hook.current.confirm, null);
  assert.deepEqual(broken.notices, ['连不上这台电脑的后台：断了']);
  assert.equal(broken.store.get().turns.length, 4);
});

test('windows without retract hide the button; nothing to retract or a closed call disables it', async t => {
  const kiro = await call(t, { support: { rounds: [], reason: 'unsupported_window' } });
  assert.equal(kiro.hook.current.shown, false);

  const empty = await call(t);
  await empty.feed({ type: 'retracted', messageId: 'm1' });
  assert.equal(empty.hook.current.disabled, true);

  const failed = await call(t);
  await failed.feed({ type: 'problem', problem: { kind: 'microphone-denied' } });
  assert.equal(failed.hook.current.disabled, true);
});

test('call store: one state, events feed it, intents go out, retract cuts from the asked turn', () => {
  const store = createCallStore();
  let seen = 0;
  const sent = [];
  store.subscribe(() => { seen += 1; });
  store.onIntent(intent => sent.push(intent));
  store.feed({ type: 'unknown' });
  assert.equal(seen, 0);
  store.feed(asked('t1', 'm1'));
  store.feed({ type: 'turn', turn: { id: 't1', side: 'me', text: '问 t1 改', messageId: 'm1' } });
  assert.deepEqual(store.get().turns.map(turn => turn.text), ['问 t1 改']);
  store.send({ type: 'mute', muted: true });
  assert.deepEqual(sent, [{ type: 'mute', muted: true }]);
  assert.equal(seen, 2);

  const base = reduceCall(reduceCall(store.get(), { type: 'muted', muted: true }), { type: 'phase', phase: 'listen' });
  assert.equal(phaseOf(base), 'muted');
  assert.equal(phaseOf(reduceCall(base, { type: 'connection', connection: { state: 'reconnecting' } })), 'retry');
  assert.equal(phaseOf(reduceCall(base, { type: 'connection', connection: { state: 'dropped' } })), 'dropped');
  assert.equal(phaseOf(reduceCall(base, { type: 'problem', problem: { kind: 'model-downloading' } })), 'wait');
  assert.equal(phaseOf(reduceCall(base, { type: 'problem', problem: { kind: 'microphone-denied' } })), 'failed');
});
