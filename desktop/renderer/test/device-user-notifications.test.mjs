import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

const notice = (id, extra = {}) => ({ id, kind: 'report', windowId: 'x', title: '测试窗口', body: '洗脸失败，已转接处理', revision: 1, closed: false, ...extra });
const refresh = async h => { await h.state('local', 'offline'); await h.state('local', 'ready'); };
const clickNotification = async (h, notification) => { await act(async () => notification.onclick()); await h.settle(); };
const headerName = h => h.app('local').querySelector('.private-caption .conversation-name')?.getAttribute('aria-description').split(' · ')[0];

test('真 App 首批静默，只读本机口子，新条目只弹一次且点击打开本机窗口', async t => {
  const batches = { local: [notice('old')], B: [notice('remote')] };
  const h = await appHarness(t, { userNotifications: { local: () => batches.local, B: () => batches.B } });
  assert.equal(h.notifications.length, 0);
  batches.local = [notice('new'), notice('old')];
  await h.selectDevice('B');
  assert.equal(h.app('B').hidden, false);
  await refresh(h); await refresh(h);
  assert.equal(h.notifications.length, 1); assert.equal(h.notifications[0].body, batches.local[0].body);
  const reads = h.requests.filter(request => request.route === '/api/user-notifications');
  assert.ok(reads.length >= 3); assert.ok(reads.every(request => request.id === 'local'));
  await clickNotification(h, h.notifications[0]);
  assert.deepEqual(h.bridgeCalls.filter(call => call[0] === 'focus'), [['focus']]);
  assert.equal(h.app('local').hidden, false);
  assert.equal(headerName(h), 'local window');
  assert.equal(h.notifications[0].closed, true);
});

test('真 App 只照通知口子：本机和远端状态都有 approvals，口子空就不弹', async t => {
  const approvals = [{ requestId: 'permission', title: '运行检查', tool: 'bash', input: { command: '不应出现在通知里' } }];
  const h = await appHarness(t, { statuses: { local: { approvals }, B: { approvals } }, userNotifications: { local: [], B: [] } });
  await refresh(h);
  for (const id of ['local', 'B']) {
    await h.chooseWindow(id);
    assert.equal(h.app(id).hidden, false); assert.equal(h.windowButton(id).getAttribute('aria-current'), 'page');
  }
  await refresh(h);
  assert.equal(h.notifications.length, 0);
  assert.equal(h.requests.some(request => request.id === 'B' && request.route === '/api/user-notifications'), false);
});

test('真 App 批准改字用同 tag 静默替换，关闭优先，首批已有批准不补弹', async t => {
  let batch = [notice('old', { kind: 'approval' })];
  const h = await appHarness(t, { userNotifications: { local: () => batch } });
  assert.equal(h.notifications.length, 0);
  batch = [notice('old', { kind: 'approval', revision: 2, closed: true }), notice('waiting', { kind: 'approval', body: '在等你批准：运行检查' })];
  await refresh(h); assert.equal(h.notifications.length, 1);
  const first = h.notifications[0];
  batch = [notice('waiting', { kind: 'approval', revision: 2, body: '在等你批准 2 件' })]; await refresh(h);
  const second = h.notifications[1];
  assert.equal(first.closed, true); assert.equal(second.tag, first.tag); assert.equal(second.silent, true); assert.equal(second.body, batch[0].body);
  batch = [notice('waiting', { kind: 'approval', revision: 3, closed: true })]; await refresh(h);
  assert.equal(second.closed, true); assert.equal(h.notifications.length, 2);
});

test('真 App 空窗口或已不在名册的通知只拉前台，不进入假窗口', async t => {
  let batch = [];
  const h = await appHarness(t, { userNotifications: { local: () => batch } });
  batch = [notice('backend', { windowId: null }), notice('deleted', { windowId: 'removed' })]; await refresh(h);
  assert.equal(h.notifications.length, 2);
  for (const notification of h.notifications) await clickNotification(h, notification);
  assert.equal(h.bridgeCalls.filter(call => call[0] === 'focus').length, 2);
  assert.equal(headerName(h), undefined);
});
