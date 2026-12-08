'use strict';

const { test, assert, fs, rig, until } = require('./fixtures/companion-several-rig.cjs');

test('several 21: disabling a companion succeeds with one warning when only its active record cannot be written', async t => {
  const h = await rig(t, {
    record: { workspaces: { A: 'a1', B: 'b2' } },
    roster: {
      workspaces: [{ id: 'A', displayName: 'A', companion: true }, { id: 'B', displayName: 'B', companion: true }],
      agents: [{ id: 'a1', workspace: 'A' }, { id: 'b1', workspace: 'B' }, { id: 'b2', workspace: 'B' }],
    },
  });
  const before = await h.listed();
  assert.equal(before.A.companion, true);
  assert.equal(before.A.activeMain, 'a1');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')), { workspaces: { A: 'a1', B: 'b2' } });
  const warningsBefore = h.ctx.logbook.query({}).entries.filter(entry => entry.level === 'warn' && entry.kind === 'companion-active').length;
  fs.renameSync(h.recordFile, `${h.recordFile}.before-write-failure`);
  fs.mkdirSync(h.recordFile);
  const result = await h.call('PATCH', '/api/workspaces/A', { companion: false });
  assert.equal(result.status, 200);
  const rows = await h.listed();
  assert.equal(rows.A.companion, false);
  assert.equal(Object.hasOwn(rows.A, 'activeMain'), false);
  assert.equal(rows.B.activeMain, 'b2');
  assert.equal(h.stored().workspaces.find(row => row.id === 'A').companion, false);
  const warnings = h.ctx.logbook.query({}).entries.filter(entry => entry.level === 'warn' && entry.kind === 'companion-active');
  assert.equal(warnings.length - warningsBefore, 1);
  assert.equal(warnings.at(-1).text, '活跃主窗记录写不了，本次仍照常关闭陪伴');
});

test('several 22: B without incoming Telegram falls back to B1 even when the bound A1 is earlier', async t => {
  const h = await rig(t);
  const ids = h.manager.list().map(window => window.id);
  assert.ok(ids.indexOf('a1') < ids.indexOf('b1'));
  assert.equal(h.telegram.status('a1').bound, true);
  assert.equal(h.telegram.status('b1').bound, true);
  await h.complete('a1', 'A-fallback-positive-control');
  await until(() => h.sent.some(row => row.text === 'a1-answer'), 'A fallback uses the Telegram send channel');
  assert.equal(h.sent.find(row => row.text === 'a1-answer').id, 'a1');
  await h.complete('b2', 'B-without-any-incoming-Telegram');
  await until(() => h.sent.some(row => row.text === 'b2-answer'), 'B fallback sends through an actual bot');
  assert.equal(h.sent.find(row => row.text === 'b2-answer').id, 'b1', 'B must use its own first bound bot, never the earlier A1');
});
