'use strict';

const test = require('node:test');
const HomeDelivery = require('../src/lib/HomeDelivery');
const ClaudeLoginExpiry = require('../src/lib/claude-login-expiry');
const { assert, rig, tick, ready, begin, prompts, replace, finish } = require('./fixtures/interrupted-replay.cjs');

test('HomeDelivery keeps the consumed DM batch delivered once across a silent restart', async t => {
  const h = rig(t, { workspace: 'seat', homeIdentity: { id: 'fixture-home', aliases: [] } });
  const notices = [], starts = [];
  const delivery = new HomeDelivery({ manager: h.manager, directory: h.root, kind: 'mousecrew',
    connected: () => true, post: async () => ({}), get: async () => ({}), download: async () => Buffer.alloc(0),
    say: (_level, text) => notices.push(text), onDmStart: (...args) => starts.push(args) });
  t.after(() => delivery.destroy());
  delivery.start();
  delivery.receive({ kind: 'dm', windowTargets: ['one'], mouseTargets: [],
    message: { dmId: 'fixture-dm', sender: 'fixture-human', target: 'fixture-home', content: '这句要真的答' } });
  assert.equal(delivery.queue.pending('one').length, 1);
  delivery.tick();
  await tick();
  await ready(h);
  const original = prompts(h.procs[0]);
  assert.equal(original.length, 1);
  assert.match(original[0], /这句要真的答/);
  assert.equal(delivery.queue.pending('one').length, 0, 'onStart consumed the actual durable batch');
  h.rt.restart();
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), original, 'freshness must not discard the consumed batch');
  await finish(h);
  delivery.tick();
  await tick();
  assert.equal(starts.length, 1);
  assert.deepEqual(prompts(h.procs[1]), original);
  assert.ok(!notices.some(text => text.includes('执行失败')));
  assert.equal(h.events.filter(event => event.kind === 'done').length, 1);
});

test('the native Pi background wake replays its first composed batch without composing an empty one', async t => {
  const h = rig(t);
  const deliveries = [];
  h.manager.on('delivery', event => deliveries.push(event));
  h.rt.wake();
  await ready(h);
  h.rt._backgroundWake.finished({ taskId: 'finished-fixture', description: 'task', status: 'completed' });
  await ready(h);
  const original = prompts(h.procs[0]);
  assert.equal(original.length, 1);
  assert.match(original[0], /finished-fixture \(task\): completed/);
  assert.equal(h.rt._backgroundWake.pending.size, 0);
  h.rt.restart();
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), original);
  await finish(h);
  assert.equal(h.rt._backgroundWake.pending.size, 0);
  assert.equal(h.rt._backgroundWake.holding.size, 0);
  assert.equal(deliveries.length, 1);
  assert.equal(h.events.filter(event => event.kind === 'done').length, 1);
  assert.equal(h.rt.queue.length, 0);
});

test('login exit keeps its existing single login retry instead of adding a restart replay', async t => {
  const login = new ClaudeLoginExpiry({ provider: async () => ({ loggedIn: false }), notify: async () => {},
    clock: { setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer) } });
  const h = rig(t, { runner: 'claude' }, { loginExpiry: login });
  const first = await begin(h, 'login opener');
  h.rt._handleSignal({ type: 'login-required', message: 'Login expired · Please run /login' });
  h.procs[0].closeNow(1);
  await tick();
  assert.equal(h.rt.queue.length, 1);
  assert.notEqual(h.rt.queue[0], first.job);
  assert.equal(h.rt.queue[0]._restartReplay, undefined, 'only the existing login owner made a retry');
  assert.equal(login.complete(h.rt.cfg.claudeHome), 1);
  await ready(h);
  assert.deepEqual(prompts(h.procs[1]), ['login opener']);
  await finish(h);
  assert.equal((await first.work).text, '真回话');
  assert.equal(h.rt.queue.length, 0);
});
