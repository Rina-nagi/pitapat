// home-read-cache 自己的行为：回上一份、同时只问一次、写后作废、5 分钟窗口、内存封顶。
// 真 HTTP 口子上「家里慢时读立刻回」在 test/home-data.test.js 里验。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHomeReadCache, DEFAULT_MAX_STALE_MS } = require('../src/lib/home-read-cache');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('手上有上一份：第二次读立刻回旧的，同时才去家里取新的', async () => {
  let clock = 0;
  const cache = createHomeReadCache({ now: () => clock });
  let calls = 0;
  let next = deferred();
  const load = () => { calls += 1; return next.promise; };

  const first = cache.read('k', load);
  next.resolve({ v: 1 });
  assert.deepEqual(await first, { v: 1 });
  assert.equal(calls, 1);

  clock = 3000;                            // 过了「刚取回来别再问」那两秒
  next = deferred();                       // 家里这次一直不回
  const second = cache.read('k', load);
  assert.deepEqual(await second, { v: 1 });  // 不用等家里
  assert.equal(calls, 2, '后台要去取新的');

  next.resolve({ v: 2 });
  await tick();
  clock = 6000;
  assert.deepEqual(await cache.read('k', load), { v: 2 });
});

test('刚取回来那两秒里不再问一次，过了两秒才去取新的', async () => {
  let clock = 0;
  const cache = createHomeReadCache({ now: () => clock });
  let calls = 0;
  assert.deepEqual(await cache.read('k', async () => { calls += 1; return { v: 1 }; }), { v: 1 });

  clock = 1500;
  assert.deepEqual(await cache.read('k', async () => { calls += 1; return { v: 2 }; }), { v: 1 });
  assert.equal(calls, 1, '刚取回来：不再问一次（切窗口不该变成一串请求）');

  clock = 2500;
  assert.deepEqual(await cache.read('k', async () => { calls += 1; return { v: 3 }; }), { v: 1 });
  await tick();
  assert.equal(calls, 2, '过了两秒：先回旧的，后台去取新的');
});

test('同一样同时来三个读，家里只被问一次', async () => {
  const cache = createHomeReadCache();
  let calls = 0;
  const only = deferred();
  const load = () => { calls += 1; return only.promise; };

  const all = Promise.all([cache.read('k', load), cache.read('k', load), cache.read('k', load)]);
  await tick();
  assert.equal(calls, 1);
  only.resolve(['row']);
  assert.deepEqual(await all, [['row'], ['row'], ['row']]);
  assert.equal(calls, 1);
});

test('写成功以后手上作废：下一次读等家里的新结果', async () => {
  const cache = createHomeReadCache();
  let value = 1;
  const load = async () => ({ v: value });

  assert.deepEqual(await cache.read('k', load), { v: 1 });
  assert.deepEqual(await cache.read('k', load), { v: 1 });   // 这一份是手上旧的
  cache.invalidate();
  value = 2;
  assert.deepEqual(await cache.read('k', load), { v: 2 });
});

test('写之前发出的取数回来了也不落盘', async () => {
  const cache = createHomeReadCache();
  const slow = deferred();
  const waiting = cache.read('k', () => slow.promise);   // 手上没有 ⇒ 等它
  cache.invalidate();                                    // 这中间写成功了
  slow.resolve({ v: '写之前的' });
  assert.deepEqual(await waiting, { v: '写之前的' });     // 它问的时候还没有写

  let calls = 0;
  const fresh = async () => { calls += 1; return { v: '写之后的' }; };
  assert.deepEqual(await cache.read('k', fresh), { v: '写之后的' });
  assert.equal(calls, 1);
});

test('超过 5 分钟没刷新成功、这次又取不到 ⇒ 抛错；还在窗口里 ⇒ 回手上那份', async () => {
  let clock = 0;
  const cache = createHomeReadCache({ now: () => clock });
  assert.deepEqual(await cache.read('k', async () => ({ v: 0 })), { v: 0 });

  const offline = async () => { throw new Error('disconnected'); };
  clock = DEFAULT_MAX_STALE_MS - 1000;
  assert.deepEqual(await cache.read('k', offline), { v: 0 }, '4 分 59 秒：回手上那份');
  await tick();                                            // 后台那次失败静默

  clock = DEFAULT_MAX_STALE_MS + 1000;
  await assert.rejects(() => cache.read('k', offline), /disconnected/);
});

test('内存封顶：装不下时先扔最久没刷新的那份，扔掉的读要重新等家里', async () => {
  const cache = createHomeReadCache({ maxBytes: 100 });   // 每条约 80 字节，只装得下一条
  const value = (tag) => ({ tag, big: 'x'.repeat(60) });
  const load = (tag) => async () => value(tag);

  assert.deepEqual(await cache.read('k1', load('1')), value('1'));
  assert.deepEqual(await cache.read('k2', load('2')), value('2'));

  const slow = deferred();
  let settled = false;
  const waiting = cache.read('k1', () => slow.promise);
  waiting.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, 'k1 已经被扔了，这一次要等家里');
  slow.resolve(value('1'));
  assert.deepEqual(await waiting, value('1'));
});

test('单条就超过总量上限的不进缓存：下一次读照旧等家里', async () => {
  const cache = createHomeReadCache({ maxBytes: 50 });
  let calls = 0;
  const load = async () => { calls += 1; return { big: 'x'.repeat(60) }; };

  await cache.read('k', load);
  await cache.read('k', load);
  assert.equal(calls, 2);
});