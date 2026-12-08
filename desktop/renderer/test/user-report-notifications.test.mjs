import test from 'node:test';
import assert from 'node:assert/strict';
import startUserReportNotifications from '../src/userReportNotifications.js';

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const notice = (id, extra = {}) => ({ id, kind: 'report', windowId: 'one', title: '窗口一', body: '已转接处理', closed: false, revision: 1, ...extra });
function fixture(t, { initial = [], kind = 'local', focusBridge = true } = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let data = initial, agents = { one: {}, two: {} }, device = { kind, state: 'ready' }, loader, failConstruction = false;
  const notifications = [], opened = [], openedOrders = [], errors = [], requests = [], listeners = new Set(), focused = [];
  const previousWindow = globalThis.window;
  globalThis.window = { focus() { focused.push('renderer'); } };
  t.after(() => { globalThis.window = previousWindow; });
  const stop = startUserReportNotifications({
    client: {
      device: () => device,
      bridge: focusBridge ? { focusMainWindow() { focused.push('main'); } } : undefined,
      api: async (route, options) => { requests.push({ route, options }); return loader ? loader() : { notifications: structuredClone(data) }; },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    },
    getAgents: () => agents, onOpen: id => opened.push(id), onOpenOrder: id => openedOrders.push(id), onError: error => errors.push(error),
    createNotification(title, options) {
      if (failConstruction) throw new Error('通知权限未开放');
      const value = { title, ...options, close() { value.closed = true; value.onclose?.(); } };
      notifications.push(value); return value;
    },
  });
  t.after(() => stop?.());
  return {
    notifications, opened, openedOrders, errors, requests, focused, listeners, stop,
    setData(value) { data = value; }, setAgents(value) { agents = value; }, setLoader(value) { loader = value; },
    failConstruction(value) { failConstruction = value; },
    async poll() { t.mock.timers.tick(5000); await flush(); },
    async state(state) { device = { ...device, state }; for (const listener of listeners) listener(device); await flush(); },
  };
}

test('首次成功整批只记不弹，空首批也算成功，之后每个新条目只弹一次', async t => {
  const h = fixture(t, { initial: [notice('old'), notice('waiting', { kind: 'approval' })] });
  await flush(); assert.equal(h.notifications.length, 0);
  h.setData([notice('new'), notice('old'), notice('waiting', { kind: 'approval', revision: 2 })]);
  await h.poll(); await h.poll();
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].title, '窗口一'); assert.equal(h.notifications[0].body, '已转接处理');
  assert.equal(h.notifications[0].silent, undefined);
  h.setData([notice('handled', { body: '已处理' }), notice('new')]); await h.poll();
  assert.equal(h.notifications.length, 2); assert.equal(h.notifications[1].body, '已处理');
  assert.ok(h.requests.every(request => request.route === '/api/user-notifications' && request.options.cache === 'no-store'));
});

test('已有工单验收提醒首次即弹，点击进入工单不猜窗口，决定后提醒消失', async t => {
  const h = fixture(t, { initial: [notice('review:APP-1', { kind: 'approval', windowId: null, orderId: 'APP-1' })] });
  await flush(); assert.equal(h.notifications.length, 1);
  h.setAgents({}); h.notifications[0].onclick();
  assert.deepEqual(h.openedOrders, ['APP-1']); assert.deepEqual(h.opened, []); assert.deepEqual(h.focused, ['main']);
  await h.poll(); assert.equal(h.notifications.length, 1);
  h.setData([notice('review:APP-2', { kind: 'approval', windowId: null, orderId: 'APP-2' })]); await h.poll();
  assert.equal(h.notifications.length, 2); h.setData([]); await h.poll(); assert.equal(h.notifications[1].closed, true);
});

test('批准改字关闭旧通知，以同 tag、silent 和新字替换，重复读取不改', async t => {
  const h = fixture(t); await flush();
  h.setData([notice('approval', { kind: 'approval', body: '在等你批准：运行检查' })]); await h.poll();
  const first = h.notifications[0]; assert.ok(first); assert.ok(first.tag);
  h.setData([notice('approval', { kind: 'approval', body: '在等你批准 2 件', revision: 2 })]); await h.poll();
  const second = h.notifications[1];
  assert.equal(first.closed, true); assert.equal(second.tag, first.tag); assert.equal(second.silent, true);
  assert.equal(second.body, '在等你批准 2 件'); assert.equal(second.closed, undefined);
  first.onclick(); assert.equal(h.focused.length, 0);
  first.onclose(); await h.poll(); assert.equal(h.notifications.length, 2);
  h.setData([notice('approval', { kind: 'approval', body: '在等你批准：运行检查', revision: 3 })]); await h.poll();
  const third = h.notifications[2];
  assert.equal(second.closed, true); assert.equal(third.tag, first.tag); assert.equal(third.silent, true);
});

test('closed 优先于 revision，未弹过的已关闭条目不弹，消失的批准通知也收掉', async t => {
  const h = fixture(t); await flush();
  h.setData([notice('approval', { kind: 'approval' })]); await h.poll();
  h.setData([notice('approval', { kind: 'approval', closed: true, revision: 2 }), notice('already-closed', { kind: 'approval', closed: true, revision: 4 })]); await h.poll();
  assert.equal(h.notifications[0].closed, true); assert.equal(h.notifications.length, 1);
  h.setData([notice('next', { kind: 'approval' })]); await h.poll();
  assert.equal(h.notifications.length, 2);
  h.setData([]); await h.poll(); assert.equal(h.notifications[1].closed, true);
});

test('点击拉回主窗并查询最新名册，空 id 或已删窗口不改变选择', async t => {
  const h = fixture(t); await flush();
  h.setData([notice('good'), notice('gone', { windowId: 'two' }), notice('backend', { windowId: null })]); await h.poll();
  h.setAgents({ one: {} });
  for (const notification of h.notifications) notification.onclick();
  assert.deepEqual(h.focused, ['main', 'main', 'main']); assert.deepEqual(h.opened, ['one']);
  assert.ok(h.notifications.every(notification => notification.closed));
});

test('主窗桥缺失时沿现有 renderer focus 退路，点击后同条不再弹', async t => {
  const h = fixture(t, { focusBridge: false }); await flush();
  h.setData([notice('new')]); await h.poll(); h.notifications[0].onclick(); await h.poll();
  assert.deepEqual(h.focused, ['renderer']); assert.deepEqual(h.opened, ['one']); assert.equal(h.notifications.length, 1);
});

test('构造抛错吞掉且不反复尝试，别的条目仍可弹', async t => {
  const h = fixture(t); await flush(); h.failConstruction(true);
  h.setData([notice('denied')]); await h.poll(); assert.deepEqual(h.errors, []);
  h.failConstruction(false); await h.poll(); assert.equal(h.notifications.length, 0);
  h.setData([notice('later'), notice('denied')]); await h.poll(); assert.equal(h.notifications.length, 1);
});

test('读取失败和坏回包报错但不阻断后续轮询', async t => {
  const h = fixture(t); h.setLoader(() => { throw new Error('暂时断开'); });
  await flush(); await h.poll(); assert.deepEqual(h.errors, ['暂时断开']);
  h.setLoader(() => ({ notifications: null })); await h.poll(); assert.equal(h.errors.length, 2);
  h.setLoader(null); h.setData([notice('new')]); await h.poll();
  assert.equal(h.notifications.length, 1);
});

test('首次读失败后首次成功仍静默', async t => {
  let reject;
  const h = fixture(t, { initial: null }); await flush(); assert.equal(h.errors.length, 1);
  h.setLoader(() => new Promise((resolve, fail) => { reject = fail; }));
  await h.poll(); reject(new Error('暂时断开')); await flush();
  h.setLoader(null); h.setData([notice('first')]); await h.poll();
  assert.equal(h.notifications.length, 0);
  h.setData([notice('second'), notice('first')]); await h.poll(); assert.equal(h.notifications.length, 1);
});

test('读取串行，断连废弃迟到结果，重连保留去重状态，卸载后不再读或弹', async t => {
  const h = fixture(t); await flush();
  h.setData([notice('shown')]); await h.poll();
  let resolve;
  h.setLoader(() => new Promise(done => { resolve = done; })); await h.poll();
  const count = h.requests.length, signal = h.requests.at(-1).options.signal;
  await h.poll(); assert.equal(h.requests.length, count);
  await h.state('offline'); assert.equal(signal.aborted, true);
  resolve({ notifications: [notice('late')] }); await flush(); await h.poll();
  assert.equal(h.notifications.length, 1); assert.equal(h.requests.length, count);
  h.setLoader(null); h.setData([notice('shown')]); await h.state('ready'); assert.equal(h.notifications.length, 1);
  h.setLoader(() => new Promise(done => { resolve = done; })); await h.poll();
  const finalSignal = h.requests.at(-1).options.signal, finalCount = h.requests.length;
  h.stop(); assert.equal(finalSignal.aborted, true); assert.equal(h.listeners.size, 0); assert.equal(h.notifications[0].closed, true);
  resolve({ notifications: [notice('after-stop')] }); await flush(); await h.poll();
  assert.equal(h.notifications.length, 1); assert.equal(h.requests.length, finalCount);
});

test('远端不订阅、不读取也不创建桌面通知', async t => {
  const h = fixture(t, { kind: 'ssh', initial: [notice('remote')] }); await flush(); await h.poll();
  assert.equal(h.requests.length, 0); assert.equal(h.listeners.size, 0); assert.equal(h.notifications.length, 0);
});
