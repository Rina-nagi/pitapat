'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readHomeBridge } = require('../src/lib/home-bridge-config');
const { backend, insert, rows, backups, until } = require('./linked-archive-move-fixture.cjs');

test('real linked join and backend restart automatically resume an import-before-move interruption with no duplicates', async t => {
  const home = await backend(t, { member: false });
  const initial = await backend(t, { member: true });
  for (let n = 0; n < 23; n++) insert(initial, 'member-window', `linked-original-${n}`);
  const original = rows(initial, 'member-window');
  const code = await home.request('POST', '/api/device-pair/codes', { address: home.base });
  assert.equal(code.status, 200);
  const joined = await initial.request('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: 'Linked member' });
  assert.equal(joined.status, 200);
  assert.equal((await initial.request('GET', '/api/device-link')).body.linked, true);
  const root = initial.root;
  await initial.close();
  const readBridge = () => readHomeBridge(path.join(root, 'home-bridge.json'), name => path.resolve(root, name));
  const interrupted = await backend(t, { root, member: true, homeBridge: readBridge() });
  const send = interrupted.ctx.homeBridge.requestData.bind(interrupted.ctx.homeBridge);
  let interruptedAfterImport = false;
  interrupted.ctx.homeBridge.requestData = async (...args) => {
    const response = await send(...args);
    if (args[1] === '/api/archive-move/import') {
      interruptedAfterImport = true;
      interrupted.ctx.homeBridge.destroy();
    }
    return response;
  };
  interrupted.ctx.homeBridge.start();
  await until(() => home.ctx.manager.get('home-window'));
  if (!interruptedAfterImport) interrupted.ctx.homeBridge.retry();
  await until(() => interruptedAfterImport);
  assert.equal(rows(home, 'home-window').length, 23, 'real home accepted every original before the interruption');
  assert.deepEqual(rows(interrupted, 'member-window'), original);
  assert.equal(backups(interrupted).length, 0, 'destroy before local commit must not move the originals');
  await interrupted.close();
  const resumed = await backend(t, { root, member: true, homeBridge: readBridge() });
  resumed.ctx.homeBridge.start();
  await until(() => rows(resumed, 'member-window').length === 0);
  assert.equal(rows(home, 'home-window').length, 23, 'real importMoved counts replayed rows as existing');
  assert.deepEqual(rows(home, 'home-window').map(row => [row.content, row.ts]), original.map(row => [row.content, row.ts]));
  assert.deepEqual(backups(resumed).map(row => JSON.parse(row.message_json)), original);
  const homeHistory = await home.request('GET', '/api/agent/home-window/history?limit=200');
  const memberHistory = await resumed.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(homeHistory.status, 200); assert.equal(memberHistory.status, 200);
  assert.deepEqual(homeHistory.body.messages.map(row => row.content), original.map(row => row.content));
  assert.deepEqual(memberHistory.body.messages.map(row => row.content), original.map(row => row.content));
  const imports = home.requests.filter(row => row.url === '/api/archive-move/import').length;
  resumed.ctx.homeBridge.retry();
  await until(() => resumed.ctx.homeBridge.connected);
  const historyAgain = await resumed.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(historyAgain.body.messages.length, 23);
  assert.equal(home.requests.filter(row => row.url === '/api/archive-move/import').length, imports,
    'after commit an empty local archive is not sent again');
});
