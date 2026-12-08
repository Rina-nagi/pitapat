'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { backend, until } = require('./linked-archive-move-fixture.cjs');
const { readHomeBridge } = require('../src/lib/home-bridge-config');
const { LOCAL, liveMemory, seedThreeMemories, verifyMovedMemories } = require('./memory-move-fixture.cjs');

test('关联码真加入重启后成员自己搬记忆；原话为空仍搬，断在收到后 destroy 不挪，重启续传', async t => {
  const home = await backend(t, { member: false });
  const memory = { library: false, recall: false };
  const initial = await backend(t, { member: true, memory });
  assert.equal(initial.ctx.config.workspaces[0].memory.library, false);
  const before = seedThreeMemories(initial);
  const code = await home.request('POST', '/api/device-pair/codes', { address: home.base });
  const joined = await initial.request('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: 'Memory member' });
  assert.equal(joined.status, 200);
  const root = initial.root;
  await initial.close();
  const bridge = () => readHomeBridge(path.join(root, 'home-bridge.json'), name => path.resolve(root, name));
  const interrupted = await backend(t, { root, member: true, homeBridge: bridge(), memory });
  const send = interrupted.ctx.homeBridge.requestData.bind(interrupted.ctx.homeBridge);
  let received = false;
  interrupted.ctx.homeBridge.requestData = async (...args) => {
    const result = await send(...args);
    if (args[1].endsWith('/memory/move')) {
      received = true;
      interrupted.ctx.homeBridge.destroy();
    }
    return result;
  };
  interrupted.ctx.homeBridge.start();
  await until(() => home.ctx.manager.get('home-window'));
  if (!received) interrupted.ctx.homeBridge.retry();
  await until(() => received);
  assert.equal(liveMemory(interrupted).list(LOCAL).length, 3);
  await interrupted.close();
  const resumed = await backend(t, { root, member: true, homeBridge: bridge(), memory });
  resumed.ctx.homeBridge.start();
  await until(() => liveMemory(resumed).list(LOCAL).length === 0);
  await verifyMovedMemories(home, resumed, before);
});
