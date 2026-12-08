import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { balanceMetric, balanceStatus, balanceUnreadable, balanceUpgrade, createBalanceReader } from '../src/deviceBalances.js';
import { all, click, failOnConsoleErrors, idle, load, mount } from './dom-harness.mjs';

failOnConsoleErrors();

const metric = (id, value, currency = 'CNY') => ({ id, label: id, value, unit: 'currency', currency });
const found = (providerId = 'deepseek') => ({ providerId, status: 'found', capturedAt: 1793019600000, metrics: [metric('cny-total', '128.60'), metric('cny-granted', '8.60'), metric('cny-topped-up', '120.00'), { id: 'api-availability', label: 'API calls', value: 'available' }] });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture(t) {
  let revision = 0;
  const calls = [], client = { deviceId: 'A', revision: () => revision, api: async (route, options) => { calls.push({ route, options }); return { providers: [found()] }; } };
  const reader = createBalanceReader(client); t.after(reader.dispose);
  const view = { client, revision, active: true, visible: true };
  return { client, reader, calls, view, open: extra => reader.setView({ ...view, ...extra }), change: () => ++revision };
}
async function balances(t, providers, extra = {}) {
  const view = await mount(React.createElement(load('UsageBalances.jsx'), { state: { providers }, enabled: true, connected: true, onRefresh() {}, ...extra }));
  t.after(view.unmount);
  return view.container;
}
const html = async (t, providers, extra) => (await balances(t, providers, extra)).innerHTML;

test('ordinary entry reads once without fresh, identical view stays idle, reentry reads once', async t => {
  const f = fixture(t); f.open(); await idle(); f.open(); await idle();
  assert.deepEqual(f.calls.map(call => call.route), ['/api/usage/balances']);
  f.open({ active: false }); f.open(); await idle();
  assert.deepEqual(f.calls.map(call => call.route), ['/api/usage/balances', '/api/usage/balances']);
  assert.equal(f.calls[0].options.cache, 'no-store');
});
test('returning to the API balance keeps the known balance while rechecking it', async t => {
  const f = fixture(t); f.open(); await idle();
  const previous = f.reader.snapshot().providers, held = deferred(); f.client.api = () => held.promise;
  f.open({ active: false }); f.open();
  const pending = f.reader.snapshot();
  assert.equal(pending.providers, previous); assert.equal(pending.readingSelection, 'api');
  assert.match(await html(t, previous, { state: pending }), /正在读取这台设备的余额.*128.60/s);
  held.resolve({ providers: [found('current')] }); await idle();
  assert.equal(f.reader.snapshot().providers[0].providerId, 'current');
  assert.equal(f.reader.snapshot().readingSelection, null);
});
test('fresh supersedes an unfinished ordinary read, locks duplicates and ignores its late receipt', async t => {
  const f = fixture(t), ordinary = deferred(), fresh = deferred();
  f.client.api = (route, options) => { f.calls.push({ route, options }); return route.endsWith('fresh=1') ? fresh.promise : ordinary.promise; };
  f.open(); assert.equal(f.reader.snapshot().loading, true); assert.equal(f.reader.snapshot().refreshing, false);
  const reading = f.reader.refresh(); await f.reader.refresh();
  assert.deepEqual(f.calls.map(call => call.route), ['/api/usage/balances', '/api/usage/balances?fresh=1']);
  assert.equal(f.calls[0].options.signal.aborted, true); assert.equal(f.reader.snapshot().refreshing, true);
  ordinary.resolve({ providers: [found('too-late')] }); await idle();
  assert.equal(f.reader.snapshot().refreshing, true); assert.equal(f.reader.snapshot().providers.length, 0);
  fresh.resolve({ providers: [found('current')] }); await reading;
  assert.equal(f.reader.snapshot().providers[0].providerId, 'current'); assert.equal(f.reader.snapshot().refreshing, false);
});
for (const failure of ['provider', 'empty', 'network']) test(`${failure} failure retains last found amount as explicitly old, then success removes it`, async t => {
  const f = fixture(t); f.open(); await idle();
  f.client.api = async () => { if (failure === 'network') throw Error('fixture-secret'); return { providers: failure === 'empty' ? [] : [{ providerId: 'deepseek', status: 'unavailable', reason: 'timeout' }] }; };
  await f.reader.refresh(); const state = f.reader.snapshot(), row = state.providers[0];
  assert.equal(row.status, 'unavailable'); assert.equal(row.previous.metrics[0].value, '128.60');
  assert.match(await html(t, state.providers), /这次没查到余额.*上次：.*查到 · 旧值，仅供参考.*128.60/s);
  assert.doesNotMatch(await html(t, state.providers, { state }), /fixture-secret/);
  f.client.api = async () => ({ providers: [found()] }); await f.reader.refresh(); assert.equal(f.reader.snapshot().providers[0].previous, undefined);
});
for (const transition of ['device', 'hidden', 'revision']) test(`${transition} clears prior numbers and invalidates old-device requests`, async t => {
  const f = fixture(t); f.open(); await idle(); const held = deferred(); f.client.api = () => held.promise;
  const reading = f.reader.refresh();
  if (transition === 'device') f.open({ client: { deviceId: 'B', revision: () => 0, api: async () => { throw Error('offline'); } } });
  if (transition === 'hidden') f.open({ visible: false, active: false });
  if (transition === 'revision') { f.change(); f.open({ revision: 1, active: false }); }
  assert.equal(f.reader.snapshot().providers.length, 0);
  held.resolve({ providers: [found('old-device')] }); await reading; await idle();
  assert.equal(f.reader.snapshot().providers.length, 0);
});
test('hidden page cannot manually refresh; disposing clears memory and ignores pending replies', async t => {
  const f = fixture(t); f.open({ visible: false }); await f.reader.refresh(); assert.equal(f.calls.length, 0);
  const held = deferred(); f.client.api = () => held.promise; f.open(); f.reader.dispose(); held.resolve({ providers: [found()] }); await idle();
  assert.equal(f.reader.snapshot().providers.length, 0);
});
for (const kind of ['empty', '404', 'network']) test(`${kind} initial result is unknown or needs an upgrade, never zero or no providers`, async t => {
  const f = fixture(t); f.client.api = async () => { if (kind === 'empty') return { providers: [] }; throw Object.assign(Error('private diagnostic'), { status: kind === '404' ? 404 : 500 }); };
  f.open(); await idle(); const state = f.reader.snapshot();
  assert.equal(state.error, kind === '404' ? balanceUpgrade : balanceUnreadable);
  assert.equal(state.providers.length, 0); assert.equal(state.loading, false);
  assert.doesNotMatch(await html(t, [], { state }), /private diagnostic|device-error|¥0|没有余额/);
});
test('text metrics stay text, currency values remain separate and grants are not added to totals', async t => {
  const row = found(); row.metrics.push(metric('eur-total', '7.20', 'EUR'));
  const output = await html(t, [row]);
  assert.match(output, /128.60 <span>CNY/); assert.match(output, /7.20 <span>EUR/);
  assert.match(output, /赠送：8.60 CNY/); assert.match(output, /充值：120.00 CNY/);
  assert.match(output, /API 可用性：available/); assert.doesNotMatch(output, /135.80|257.20|<strong>available/);
  assert.deepEqual(balanceMetric({ id: 'other', label: 'Unfamiliar', value: 'available' }), { label: 'Unfamiliar', value: 'available', unit: '', amount: false });
});
test('five statuses sort stably, fifth API provider needs expansion, failures stay out of folds', async t => {
  const rows = [{ providerId: 'unsupported', status: 'unsupported' }, { providerId: 'failed', status: 'unavailable', reason: 'unknown-raw-reason' }, found('first'), found('second'), found('third'), { providerId: 'sub', status: 'subscription' }, { providerId: 'unconfigured', status: 'not-configured' }];
  const root = await balances(t, rows); let output = root.innerHTML;
  assert.deepEqual(all(root, '[data-provider]').map(node => node.dataset.provider), ['first', 'second', 'third', 'failed']);
  assert.match(output, /订阅登录 1 家/); assert.match(output, /未配置的家（1 家）/); assert.doesNotMatch(output, /unknown-raw-reason/);
  const fold = output.indexOf('<details'); assert.ok(output.indexOf('data-provider="failed"') < fold);
  const more = root.querySelector('button[aria-expanded="false"]'); assert.equal(more.textContent, '展开其余 1 家');
  await click(more); output = root.innerHTML;
  assert.match(output, /data-provider="unsupported"/); assert.match(output, /查询组件还不能读这家的余额/);
  assert.equal(root.querySelector('button[aria-expanded="true"]').textContent, '收起其他家');
  assert.doesNotMatch(await html(t, [found()]), /<details/);
});
test('offline, initial loading, refresh busy, missing component and all unavailable reasons have distinct copy', async t => {
  const offline = await html(t, [found()], { connected: false });
  assert.match(offline, /设备离线，连回来以后再查/);
  assert.doesNotMatch(offline, /128.60/);
  assert.match(await html(t, [], { state: { readingSelection: 'api', providers: [] } }), /正在读取这台设备的余额/);
  const busy = await html(t, [], { state: { loading: true, refreshing: true, providers: [] } }); assert.match(busy, /aria-busy="true" disabled/);
  const missing = await html(t, [{ providerId: 'remote', status: 'unavailable', reason: 'pi-usage-unavailable' }]);
  assert.match(missing, /没装余额查询组件/); assert.match(missing, /不是没钱，也不是没配 API key/); assert.match(missing, /余额未知/);
  assert.match(balanceStatus({ status: 'unavailable', reason: 'billing-unknown' }), /还分不清.*暂未查余额/);
  for (const reason of ['service-missing', 'probe-failed', 'query-failed', 'timeout', 'protocol-error']) assert.match(balanceStatus({ status: 'unavailable', reason }), /这次连不上这家，余额未知/);
  assert.equal(balanceStatus({ status: 'unavailable', reason: 'unqueried' }), '这次取不到，余额未知。');
});
