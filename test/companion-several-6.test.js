'use strict';

const { test, assert, fs, path, rig, until } = require('./fixtures/companion-several-rig.cjs');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const HomeWake = require('../src/lib/HomeWake');

test('several 16: an explicitly requested companion side mode is persisted verbatim', async t => {
  const h = await rig(t);
  const opened = await h.call('POST', '/api/workspaces/A/side-windows', {
    thread: 'Explicit-side', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' }, compactKind: 'companion',
  });
  assert.equal(opened.status, 201);
  const row = h.stored().agents.find(window => window.id === opened.body.id);
  assert.equal(row.compactKind, 'companion');
  assert.equal(row.side.parent, 'a1');
});

test('several 17: a group mention of B calls only its selected B2 main', async t => {
  const h = await rig(t);
  await h.complete('b1', 'B1-used-to-be-awake');
  await h.complete('b2', 'B2-now-awake');
  assert.equal(h.manager.runtime('b1').proc, null);
  const response = await h.call('POST', '/api/group/chat', { message: '@B B-group-only' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.mentions, ['b2']);
  await until(() => h.prompts.some(row => row.text.includes('B-group-only')), 'group reaches an actual Pi prompt');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('B-group-only')).map(row => row.id), ['b2']);
  assert.equal(h.manager.runtime('b1').proc, null);
  await h.reply('b2');
});

test('several 18: heartbeat and a home wake file both reach selected B2 instead of sleeping B1', async t => {
  const h = await rig(t);
  await h.complete('b1', 'B1-positive-process');
  assert.ok(h.manager.runtime('b1').proc);
  await h.complete('b2', 'B2-selected-for-home');
  const heartbeat = new HomeHeartbeat({ manager: h.manager, directory: h.dataDir,
    config: { enabled: true, schedule: { 'companion-b': [10] }, template: 'B-clock-{id}' },
    now: () => new Date(2026, 10, 29, 10, 1) });
  t.after(() => heartbeat.destroy());
  heartbeat.start();
  await until(() => h.prompts.some(row => row.text.includes('B-clock-')), 'heartbeat produces an actual prompt');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('B-clock-')).map(row => row.id), ['b2']);
  assert.equal(h.manager.runtime('b1').proc, null);
  await h.reply('b2', 'heartbeat-answer');
  heartbeat.destroy();
  const dir = path.join(h.dataDir, 'wake-source');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'wake.json'), JSON.stringify({ agent: 'B', sender: 'fixture-home', content: 'B-home-wake', key: 'several-B' }));
  const wake = new HomeWake({ manager: h.manager, directory: h.dataDir,
    config: { enabled: true, ids: ['companion-b'], dir } });
  t.after(() => wake.destroy());
  wake.start();
  await until(() => h.prompts.some(row => row.text.includes('B-home-wake')), 'home wake file produces an actual prompt');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('B-home-wake')).map(row => row.id), ['b2']);
  assert.equal(h.manager.runtime('b1').proc, null);
  await h.reply('b2', 'home-wake-answer');
});
