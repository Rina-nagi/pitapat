'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { backend, until } = require('./linked-archive-move-fixture.cjs');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

async function connected(t, { group = false, beforeBridge, beforeConnect } = {}) {
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : null;
  const home = await backend(t, { privateFiles });
  let root;
  if (beforeBridge) {
    root = path.join(temporaryRoot(t).root, 'data');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(root, 'store.db'));
    try {
      db.exec(fs.readFileSync(path.join(__dirname, 'baseline-schema.sql'), 'utf8'));
      const store = {
        msg: { insert: db.prepare('INSERT INTO messages (channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?)') },
        transaction: fn => () => {
          db.exec('BEGIN IMMEDIATE');
          try { const result = fn(); db.exec('COMMIT'); return result; }
          catch (error) { db.exec('ROLLBACK'); throw error; }
        },
      };
      beforeBridge({ home, peer: { ctx: { store } } });
    } finally { db.close(); }
  }
  const bootstrap = await backend(t, { root, member: true, privateFiles });
  const code = await home.request('POST', '/api/device-pair/codes', { address: home.base });
  assert.equal(code.status, 200);
  const joined = await bootstrap.request('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: 'History member' });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const tokenFile = path.join(bootstrap.root, 'hub-device-key.json');
  let device;
  try { device = JSON.parse(fs.readFileSync(tokenFile, 'utf8')); }
  catch { throw new Error('linked history fixture device key is unreadable'); }
  await bootstrap.close();
  const peer = await backend(t, { root: bootstrap.root, member: true, privateFiles,
    homeBridge: { kind: 'mousecrew', privateUrl: home.base, publicUrl: home.base, tokenFile,
      ...(group ? { group: { room: 'group-dev', name: 'Group', members: [] } } : {}) } });
  assert.equal((await peer.request('GET', '/api/device-link')).body.linked, true);
  beforeConnect?.({ home, peer });
  peer.ctx.homeBridge.start();
  await until(() => peer.ctx.homeBridge.connected && home.ctx.manager.get('home-window'));
  return { home, peer, deviceKey: device.token };
}

function insert(backend, id, role, content, metadata, ts) {
  return Number(backend.ctx.store.msg.insert.run(`dm-${id}`, role, content, ts, JSON.stringify(metadata)).lastInsertRowid);
}

function seed(h, count, localTimes, { homeQuestions = true } = {}) {
  const epoch = Date.parse('2026-12-01T00:00:00.000Z');
  const expected = [];
  const add = (backend, home, role, text, metadata, millis) => {
    const ts = new Date(epoch + millis).toISOString();
    const raw = insert(backend, home ? 'home-window' : 'member-window', role, text, metadata, ts);
    expected.push({ id: home ? `home:home-window:${raw}` : raw, raw, ts, home });
  };
  h.home.ctx.store.transaction(() => {
    for (let index = 0; index < count; index++) {
      if (homeQuestions) add(h.home, true, 'user', `needle-question-${index}`, {}, index * 1000);
      add(h.home, true, 'assistant', `needle-reply-${index}`, { caller: 'dm', replyPairId: `pair-${index}` }, index * 1000 + 500);
    }
  })();
  h.peer.ctx.store.transaction(() => {
    for (let index = 0; index < count; index++) insert(h.peer, 'member-window', 'assistant', `needle-reply-${index}`,
      { caller: 'dm:home', replyPairId: `pair-${index}` }, new Date(epoch + index * 1000 + 700).toISOString());
    for (const [index, millis] of localTimes.entries()) add(h.peer, false, 'assistant', `needle-local-${index}`, { caller: 'dm' }, millis);
  })();
  expected.sort((a, b) => a.ts === b.ts ? a.home === b.home ? a.raw - b.raw : a.home ? 1 : -1 : a.ts < b.ts ? -1 : 1);
  return expected;
}

module.exports = { connected, insert, seed };
