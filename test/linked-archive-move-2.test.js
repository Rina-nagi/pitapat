'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const LinkedArchiveMove = require('../src/lib/LinkedArchiveMove');
const { unitBackend, rig, insert, rows, backups, logs } = require('./linked-archive-move-fixture.cjs');

test('linked member migration eligibility and unreadable local state', async t => {
  const h = await unitBackend(t);

  for (const kind of ['remote', 'no-home-identity']) await t.test(`does not touch ${kind} windows`, async t => {
    const r = rig(t, h);
    insert(h, r.id, 'ineligible-original');
    if (kind === 'remote') r.window.transport = 'remote';
    else delete r.window.homeIdentity;
    await r.connect();
    assert.equal(r.bridge.calls.length, 0);
    assert.equal(rows(h, r.id).length, 1);
  });

  await t.test('an archive that is not ready is left intact and logged, then retried once ready', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'archive-not-ready');
    const archive = h.ctx.conversationArchive;
    assert.equal(archive.ready, true, 'real backfill positive control');
    archive.ready = false;
    t.after(() => { archive.ready = true; });
    await r.connect();
    assert.equal(r.bridge.calls.length, 0);
    assert.equal(rows(h, r.id).length, 1);
    assert.match(logs(h).find(row => row.agent === r.id).text, /原话库还没准备好/);
    archive.ready = true;
    await r.connect();
    assert.equal(rows(h, r.id).length, 0);
  });

  await t.test('null conversationScope leaves that window intact and logs why', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'no-workspace-original');
    delete r.window.workspace;
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(r.bridge.calls.length, 0);
    assert.match(logs(h).find(row => row.agent === r.id).text, /没有可用的工作区/);
  });

  await t.test('SSH membership with no device-link.json never sends an import', async t => {
    assert.equal(h.link.status().linked, true, 'real joined-file positive control');
    const file = h.link.files.record, saved = fs.readFileSync(file);
    fs.unlinkSync(file);
    t.after(() => fs.writeFileSync(file, saved, { mode: 0o600 }));
    assert.equal(h.link.status().linked, false);
    const beforeLogs = logs(h).length;
    const r = rig(t, h);
    insert(h, r.id, 'ssh-original');
    await r.connect();
    assert.equal(r.bridge.calls.length, 0, 'SSH members must never send a self-migration import');
    assert.equal(logs(h).length, beforeLogs, 'SSH startup must not write migration logs');
    assert.equal(rows(h, r.id).length, 1);
  });

  for (const part of ['config', 'key']) await t.test(`mismatched ${part} fingerprint cannot migrate`, async t => {
    const r = rig(t, h);
    insert(h, r.id, `mismatched-${part}`);
    assert.equal(h.link.status().linked, true);
    const file = h.link.files[part], saved = fs.readFileSync(file);
    fs.appendFileSync(file, ' ');
    t.after(() => fs.writeFileSync(file, saved, { mode: 0o600 }));
    assert.equal(h.link.status().linked, false);
    await r.connect();
    assert.equal(r.bridge.calls.length, 0);
    assert.equal(rows(h, r.id).length, 1);
  });

  await t.test('files_changed when reading device-link.json preserves the source and recovers on the next retry', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'unreadable-link');
    const read = h.link.read.bind(h.link);
    let broken = true;
    t.mock.method(h.link, 'read', file => {
      if (file === h.link.files.record && broken) throw Object.assign(new Error('fixture read denied'), { code: 'files_changed' });
      return read(file);
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(r.bridge.calls.length, 0);
    assert.match(logs(h).at(-1).text, /关联资料暂时读不了/);
    broken = false;
    t.mock.timers.tick(60000); await r.worker.running;
    assert.equal(rows(h, r.id).length, 0);
  });

  await t.test('an unreadable local database cannot export or move any original', async t => {
    const r = rig(t, h);
    insert(h, r.id, 'unreadable-database');
    const fault = t.mock.method(h.ctx.conversationArchive.repository, 'moveManifest', () => {
      throw Object.assign(new Error('fixture database unavailable'), { code: 'SQLITE_CANTOPEN' });
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const before = backups(h).length, beforeLogs = logs(h).length;
    await r.connect();
    assert.equal(rows(h, r.id).length, 1);
    assert.equal(backups(h).length, before);
    assert.equal(r.bridge.calls.length, 0);
    const messages = logs(h).slice(beforeLogs);
    assert.equal(messages.length, 1, 'an unreadable database ends the trip with exactly one warning');
    assert.match(messages[0].text, /原件保留着/);
    fault.mock.restore();
    t.mock.timers.tick(60000); await r.worker.running;
    assert.equal(rows(h, r.id).length, 0, 'a readable database is retried without another connection event');
  });

  await t.test('a real local row larger than REQUEST_BYTES is retained and logged before any import is sent', async t => {
    const { REQUEST_BYTES } = require('../src/lib/dm-attachments');
    const r = rig(t, h);
    const id = insert(h, r.id, 'over-limit-original');
    h.ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?')
      .run(JSON.stringify({ localSessionId: 's'.repeat(REQUEST_BYTES) }), id);
    const before = backups(h).length;
    await r.connect();
    assert.equal(r.bridge.calls.length, 0, 'the real local paginator refuses the row before sending it');
    assert.equal(rows(h, r.id)[0].content, 'over-limit-original');
    assert.equal(JSON.parse(rows(h, r.id)[0].metadata).localSessionId.length, REQUEST_BYTES);
    assert.equal(backups(h).length, before);
    assert.match(logs(h).find(row => row.agent === r.id).text, /一条原话超过搬迁上限/);
  });

  for (const kind of ['external', 'no-bridge']) await t.test(`${kind} does not start migration`, async t => {
    const r = rig(t, h);
    insert(h, r.id, 'other-home-kind');
    r.worker.destroy();
    if (kind === 'external') r.bridge.config.kind = 'external';
    const worker = new LinkedArchiveMove({ link: h.link, member: r.member, memoryMember: r.memoryMember,
      homeBridge: kind === 'no-bridge' ? null : r.bridge, logbook: h.ctx.logbook });
    t.after(() => worker.destroy());
    r.bridge.connected = true;
    r.bridge.group.emit('connection', { connected: true });
    await worker.run();
    assert.equal(r.bridge.calls.length, 0);
    assert.equal(rows(h, r.id).length, 1);
  });
});
