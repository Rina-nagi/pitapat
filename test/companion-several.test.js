'use strict';

const { test, assert, fs, os, path, rig, until } = require('./fixtures/companion-several-rig.cjs');

test('several 01: switching A stops only A and leaves both B processes unchanged', async t => {
  const h = await rig(t);
  await h.complete('a1', 'A-awake');
  await h.complete('b1', 'B-awake');
  const b1 = h.manager.runtime('b1').proc;
  assert.ok(h.manager.runtime('a1').proc);
  assert.ok(b1);
  assert.equal(h.manager.runtime('b2').proc, null);
  await h.complete('a2', 'A-switch');
  assert.equal(h.manager.runtime('a1').proc, null);
  assert.ok(h.manager.runtime('a2').proc);
  assert.equal(h.manager.runtime('b1').proc, b1, 'B1 must not be stopped by an A switch');
  assert.equal(h.manager.runtime('b2').proc, null);
});

test('several 02: B switches while A remains queued behind its busy main', async t => {
  const h = await rig(t);
  await h.complete('b1', 'B-first');
  assert.equal((await h.chat('a1', 'A-busy')).status, 200);
  await until(() => h.prompts.some(row => row.text === 'A-busy'), 'A1 busy');
  const a1 = h.manager.runtime('a1').proc;
  const waitingA = h.chat('a2', 'A-waiting');
  waitingA.catch(() => {});
  await until(() => h.flows.some(row => row.agent === 'a2' && row.text.startsWith('等 ')), 'A switch really waiting');
  const switchingB = h.chat('b2', 'B-independent');
  switchingB.catch(() => {});
  await until(() => h.prompts.some(row => row.id === 'b2' && row.text === 'B-independent'), 'B2 wakes before A1 finishes');
  assert.equal(h.manager.runtime('b1').proc, null);
  assert.equal(h.manager.runtime('a1').proc, a1);
  assert.equal(h.manager.runtime('a1').state, 'busy');
  assert.equal(h.manager.runtime('a2').proc, null);
  await h.reply('b2');
  assert.equal((await switchingB).status, 200);
  await h.reply('a1');
  assert.equal((await waitingA).status, 200);
  await until(() => h.prompts.some(row => row.id === 'a2' && row.text === 'A-waiting'), 'A2 follows its own completed main');
  await h.reply('a2');
});

test('several 03: a closed backend is rebuilt from disk and restores both selections', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-restart-'));
  let record;
  await t.test('save and close the first real HTTP backend', async st => {
    const h = await rig(st, { dataDir });
    await h.complete('a2', 'persist-A');
    await h.complete('b2', 'persist-B');
    record = JSON.parse(fs.readFileSync(h.recordFile, 'utf8'));
    assert.deepEqual(record, { workspaces: { A: 'a2', B: 'b2' } });
  });
  await t.test('open a fresh backend against the same data directory', async st => {
    const h = await rig(st, { dataDir });
    const rows = await h.listed();
    assert.equal(rows.A.activeMain, 'a2');
    assert.equal(rows.B.activeMain, 'b2');
    assert.deepEqual(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')), record);
  });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
});
