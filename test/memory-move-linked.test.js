'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { unitBackend, rig } = require('./linked-archive-move-fixture.cjs');
const { LOCAL, HOME, entry, database, seed, liveMemory } = require('./memory-move-fixture.cjs');

test('关联成员W1收完W2超时整趟不挪，业务拒收不挡W1，恢复后补齐W2', async t => {
  const h = await unitBackend(t), target = database(t), r = rig(t, h), memory = liveMemory(h);
  const second = { partition: '', workspaceId: 'second' }, secondHome = { ...HOME, workspaceId: 'second-home' };
  seed(memory, LOCAL, entry(1));
  seed(memory, second, entry(2));
  const windows = [r.window, { ...r.window, id: 'second', workspace: 'second', homeIdentity: { id: 'second-home' } }];
  r.manager.list = () => windows;
  r.manager.get = id => windows.find(window => window.id === id);
  const commit = t.mock.method(r.memoryMember, 'commit');
  let failure = 'timeout';
  r.bridge.requestData = async (method, route, body) => {
    assert.ok(route.endsWith('/memory/move'));
    if (route === '/api/agent/second-home/memory/move') {
      if (failure === 'timeout') throw Object.assign(new Error('timeout'), { code: 'timeout' });
      if (failure === 'refused') throw Object.assign(new Error('missing'), { statusCode: 404 });
      return target.move.accept('device', secondHome, body);
    }
    return target.move.accept('device', HOME, body);
  };
  await r.connect();
  assert.deepEqual([memory.list(LOCAL).length, memory.list(second).length], [1, 1]);
  assert.equal(commit.mock.callCount(), 0);
  assert.equal(target.memory.list(HOME).length, 1);
  failure = 'refused';
  await r.worker.run();
  assert.deepEqual([memory.list(LOCAL).length, memory.list(second).length], [0, 1]);
  assert.equal(commit.mock.callCount(), 1);
  failure = null;
  await r.worker.run();
  assert.deepEqual([memory.list(LOCAL).length, memory.list(second).length], [0, 0]);
  assert.deepEqual([target.memory.list(HOME).length, target.memory.list(secondHome).length], [1, 1]);
});
