'use strict';

const { test, assert, fs, rig, until } = require('./fixtures/companion-several-rig.cjs');

test('several 04: a legacy selection belongs to its window workspace and the next switch writes only the new format', async t => {
  const h = await rig(t, { record: { windowId: 'a2' } });
  const rows = await h.listed();
  assert.equal(rows.A.activeMain, 'a2');
  assert.equal(rows.B.activeMain, 'b1');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')), { windowId: 'a2' });
  await h.complete('a1', 'next-A');
  await h.complete('b2', 'next-B');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')), { workspaces: { A: 'a1', B: 'b2' } });
});

test('several 05: a deleted legacy window leaves both companions at their first roster main', async t => {
  await t.test('a broken record produces a readable warning before the deleted-window control', async control => {
    const broken = await rig(control, { record: null });
    assert.equal(broken.ctx.logbook.query({}).entries.filter(entry => entry.level === 'warn'
      && entry.kind === 'companion-active' && entry.text === '活跃主窗记录读不了，按未记录处理').length, 1);
  });
  const h = await rig(t, { record: { windowId: 'gone' } });
  const rows = await h.listed();
  assert.equal(rows.A.activeMain, 'a1');
  assert.equal(rows.B.activeMain, 'b1');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')), { windowId: 'gone' });
  assert.equal(h.ctx.logbook.query({}).entries.filter(entry => entry.level === 'warn'
    && entry.kind === 'companion-active' && entry.text === '活跃主窗记录读不了，按未记录处理').length, 0);
});

test('several 06: Telegram entering A1 reaches active A2 and replies from A1 without touching B', async t => {
  const h = await rig(t);
  await h.complete('a2', 'A2-active');
  h.receive('b1', 'B-phone', 1);
  await until(() => h.prompts.some(row => row.id === 'b1' && row.text === 'B-phone'), 'B receives its own phone message');
  await h.reply('b1', 'B-phone-answer');
  await until(() => h.sent.some(row => row.text === 'B-phone-answer'), 'B bot sends');
  assert.equal(h.sent.find(row => row.text === 'B-phone-answer').id, 'b1');
  const b1 = h.manager.runtime('b1').proc;
  h.receive('a1', 'A-phone', 2);
  await until(() => h.prompts.some(row => row.id === 'a2' && row.text === 'A-phone'), 'A2 gets A1 bot message');
  assert.equal(h.manager.runtime('a1').proc, null);
  assert.equal(h.manager.runtime('b1').proc, b1);
  await h.reply('a2', 'A-phone-answer');
  await until(() => h.sent.some(row => row.text === 'A-phone-answer'), 'A bot sends');
  assert.equal(h.sent.find(row => row.text === 'A-phone-answer').id, 'a1');
});
