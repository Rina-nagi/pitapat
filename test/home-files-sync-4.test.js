'use strict';

const { test, assert, untilDone, flushEventLoop } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');
const HomeFilesSync = require('../src/lib/home-files-sync');

function lines(f) { return f.flows.filter(value => value.showInConversation && value.text.startsWith('家连不上')); }

test('桥断着且登记未知、没有B：不等照本机起，也不出声', async t => {
  const f = await syncFixture(t, 'member', 1);
  f.local('AGENTS.md', '离线本机');
  f.target.ctx.homeBridge.destroy();
  const before = Date.now();
  assert.equal((await f.wake(0)).agents, '离线本机');
  assert.ok(Date.now() - before < 1000, '已经断桥不能再等三秒');
  assert.equal(lines(f).length, 0);
});

test('真HTTP家三秒不回就按本机起，迟回不能再换本机或重起', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '本机旧版');
  await f.set('AGENTS.md', '家里迟到的新版本');
  const original = f.mouseFiles.list.bind(f.mouseFiles);
  let release;
  const hold = t.mock.method(f.mouseFiles, 'list', mouse => new Promise(resolve => {
    release = async () => { const reply = await original(mouse); resolve(reply); };
  }));
  const arm = globalThis.setTimeout, queue = HomeFilesSync.prototype.queue, deadlines = [];
  t.mock.method(HomeFilesSync.prototype, 'queue', function (...args) {
    const timer = t.mock.method(globalThis, 'setTimeout', (callback, delay, ...rest) => {
      deadlines.push(delay);
      return arm(callback, delay, ...rest);
    });
    try { return queue.apply(this, args); }
    finally { timer.mock.restore(); }
  });
  const before = Date.now();
  assert.equal((await f.wake(0)).agents, '本机旧版');
  const elapsed = Date.now() - before;
  assert.deepEqual(deadlines, [3000], '这回同步只等一个期限、正好三秒');
  assert.ok(elapsed >= 2800, `没等满三秒就起了：${elapsed}ms`);
  assert.equal(lines(f).length, 1);
  assert.ok(lines(f)[0].text.includes('上次跟家里对上是'));
  assert.equal(typeof release, 'function');
  const count = f.snapshots.length;
  hold.mock.restore();
  await release();
  await flushEventLoop(); await flushEventLoop();
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家里迟到的新版本');
  assert.equal(f.read('AGENTS.md'), '本机旧版');
  assert.equal(f.snapshots.length, count);
});

test('连续五回断桥只一行，对成后再断能重新说一行', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '已经对过');
  const bridge = f.target.ctx.homeBridge;
  bridge.destroy();
  for (let count = 0; count < 5; count++) { await f.wake(0); await f.stop(0); }
  assert.equal(lines(f).length, 1);
  assert.ok(lines(f)[0].text.includes((await f.status()).lastSyncedAt));
  bridge.start();
  await untilDone(() => bridge.connected, 'same backend did not reconnect');
  await f.wake(0); await f.stop(0);
  bridge.destroy();
  await f.wake(0);
  assert.equal(lines(f).length, 2);
});

test('空队列叫醒仍等同步再起，不照登录恢复只挑有队列的', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.set('AGENTS.md', '空队列也取');
  assert.equal(f.runtime(0).queue.length, 0);
  const reply = await f.target.call('POST', `/api/agent/${f.runtime(0).name}/wake`, {});
  assert.equal(reply.status, 200);
  await untilDone(() => f.snapshots.at(-1)?.agents === '空队列也取', 'empty-queue wake did not resume');
  assert.equal(f.read('AGENTS.md'), '空队列也取');
});
