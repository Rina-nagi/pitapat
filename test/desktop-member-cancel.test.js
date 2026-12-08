const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');
const MemberKeyStore = require('../desktop/main/MemberKeyStore');
const MemberDeviceSync = require('../desktop/main/MemberDeviceSync');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const key = 'z'.repeat(43);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function fixture(t, { state = 'ready', revoke } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-cancel-'));
  const registry = new DeviceRegistry({ file: path.join(root, 'devices.json') });
  const record = registry.upsertMember({ deviceKeyId: 'member-a', name: '本轮的设备', address: 'https://member.example' });
  const other = registry.upsertMember({ deviceKeyId: 'member-b', name: '别的设备', address: 'https://other.example' });
  const keys = new MemberKeyStore({ userData: root, privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined });
  keys.write({ 'member-a': { address: record.address, viewKey: key }, 'member-b': { address: other.address, viewKey: 'y'.repeat(43) } });
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false } }, event = { sender: window.webContents };
  const server = { connection: () => ({}), deviceStatus: () => ({ state: 'offline' }), onStatus: () => () => {} };
  const events = [], calls = []; let stopped = false;
  const devices = new DeviceService({ registry, server, mainWindow: () => window, sendEvent: value => events.push(value), restartLocal() {} });
  devices.connections.set(record.id, { device: () => ({ state, reason: null }), stop: async () => { stopped = true; } });
  let active = ['member-a', 'member-b'], offers = [];
  const deviceLink = { request: async (method, route) => {
    calls.push([method, route]);
    if (method === 'GET' && route === '/api/device-keys') return { devices: active.map(id => ({ id })) };
    if (method === 'GET' && route === '/api/device-offers') return { offers: structuredClone(offers) };
    if (method === 'DELETE' && route.startsWith('/api/device-keys/')) {
      if (revoke) await revoke();
      active = active.filter(id => id !== 'member-a'); return { ok: true };
    }
    if (method === 'DELETE' && route.startsWith('/api/device-offers/')) { offers = []; return { ok: true }; }
    throw Error('unexpected route');
  } };
  const sync = new MemberDeviceSync({ server, deviceLink, devices, registry, keys });
  t.after(async () => { await sync.destroy(); await devices.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, registry, record, other, keys, devices, event, sync, events, calls, stopped: () => stopped,
    offer(value) { offers = value; }, active(value) { active = value; } };
}

for (const state of ['ready', 'offline']) test(`取消格：设备${state}，收回成功才删该钥匙、留旧记录且停连接`, async t => {
  const h = fixture(t, { state });
  const other = h.registry.list().find(record => record.id === h.other.id), otherKey = h.keys.read()['member-b'];
  await h.sync.cancel(h.record.id);
  const saved = h.registry.reload().find(record => record.id === h.record.id);
  assert.equal(saved.revoked, true); assert.equal(saved.enabled, false); assert.equal(saved.name, '本轮的设备');
  assert.equal(h.keys.read()['member-a'], undefined); assert.equal(h.stopped(), true);
  assert.equal(h.devices.connections.has(h.record.id), false);
  assert.deepEqual(h.registry.list().find(record => record.id === h.other.id), other);
  assert.deepEqual(h.keys.read()['member-b'], otherKey);
  const shown = h.devices.listDevices(h.event).find(device => device.id === h.record.id);
  assert.equal(shown.state, 'offline'); assert.equal(shown.reason, 'revoked');
  for (const value of [JSON.stringify(h.events), fs.readFileSync(h.registry.file, 'utf8'), fs.readFileSync(h.keys.file, 'utf8')]) assert.equal(value.includes(key), false);
});

test('取消格：后台明确说钥匙已不存在仍清本机钥匙并留旧记录', async t => {
  const h = fixture(t, { revoke: async () => { throw Object.assign(Error('not found'), { code: 'device key not found' }); } });
  await h.sync.cancel(h.record.id);
  assert.equal(h.registry.reload()[0].revoked, true); assert.equal(h.keys.read()['member-a'], undefined);
});

for (const code of ['local_backend_unavailable', 'device key storage is unavailable']) test(`取消格：${code}原行原钥匙原连接不动`, async t => {
  const h = fixture(t, { revoke: async () => { throw Object.assign(Error('raw secret error'), { code }); } });
  const before = [fs.readFileSync(h.registry.file), fs.readFileSync(h.keys.file)];
  await assert.rejects(h.sync.cancel(h.record.id), error => error.code === 'revoke_failed' && !error.message.includes('raw secret'));
  assert.deepEqual([fs.readFileSync(h.registry.file), fs.readFileSync(h.keys.file)], before);
  assert.equal(h.stopped(), false); assert.deepEqual(h.events, []);
});

test('取消格：回话以前整行、钥匙、在线状态保持原样', async t => {
  const gate = deferred(); const h = fixture(t, { revoke: () => gate.promise });
  const before = h.devices.listDevices(h.event);
  const pending = h.sync.cancel(h.record.id);
  try {
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(h.devices.listDevices(h.event), before);
    assert.equal(h.keys.read()['member-a'].viewKey, key); assert.equal(h.stopped(), false); assert.deepEqual(h.events, []);
  } finally { gate.resolve(); await pending; }
  assert.equal(h.registry.list()[0].revoked, true);
});

test('取消格：旧记录不再收回，可删记录，之后对账和旧卡都不能复活', async t => {
  const h = fixture(t); await h.sync.cancel(h.record.id);
  const count = h.calls.filter(([method, route]) => method === 'DELETE' && route.startsWith('/api/device-keys/')).length;
  await h.sync.cancel(h.record.id);
  assert.equal(h.calls.filter(([method, route]) => method === 'DELETE' && route.startsWith('/api/device-keys/')).length, count);
  h.active(['member-a', 'member-b']);
  h.offer([{ id: 'old-offer', deviceId: 'member-a', name: '想复活旧记录', address: h.record.address, viewKey: key }]);
  await h.sync.refresh(); assert.equal(h.registry.list()[0].revoked, true); assert.equal(h.keys.read()['member-a'], undefined);
  await h.devices.removeDevice(h.event, h.record.id);
  h.active(['member-b']); h.offer([{ id: 'late-offer', deviceId: 'member-a', name: '又来的旧卡', address: h.record.address, viewKey: key }]);
  await h.sync.refresh(); assert.equal(h.registry.list().some(record => record.id === h.record.id), false);
  assert.equal(h.keys.read()['member-a'], undefined);
});

test('本机改名在新卡对账及registry重读以后保留，不把上游原名写回来', async t => {
  const h = fixture(t);
  h.devices.renameDevice(h.event, h.record.id, '只在这台的名字');
  h.devices.updateMember = async () => {};
  h.offer([{ id: 'new-offer', deviceId: 'member-a', name: '上游原名字', address: 'https://reconnected.example', viewKey: key }]);
  await h.sync.refresh();
  const restored = new DeviceRegistry({ file: h.registry.file });
  assert.equal(restored.list().find(record => record.id === h.record.id).address, 'https://reconnected.example');
  assert.equal(restored.list().find(record => record.id === h.record.id).name, '只在这台的名字');
  assert.equal(restored.list().find(record => record.id === h.record.id).customName, true);
});

test('主设备本机别名落单独名字文件，重连重读后仍在，不存钥匙', async t => {
  const h = fixture(t), address = 'https://main.example';
  h.devices.link = { id: 'link-main', address, device: () => ({ id: 'link-main', kind: 'link', role: 'main', name: 'original-host', state: 'ready' }), stop: async () => {} };
  assert.equal(h.devices.renameDevice(h.event, 'link-main', '公司电脑').name, '公司电脑');
  const namesFile = path.join(h.root, 'device-link-names.json');
  assert.equal(new DeviceRegistry({ file: h.registry.file }).linkName(address), '公司电脑');
  assert.equal(h.devices.listDevices(h.event).find(device => device.id === 'link-main').name, '公司电脑');
  assert.equal(fs.readFileSync(namesFile, 'utf8').includes(key), false);
  await assert.rejects(h.devices.setDeviceEnabled(h.event, 'link-main', false), /关联的主设备/);
});

test('取消前读不到本机钥匙：回人话，不向后台撤销、不改原文件', async t => {
  const h = fixture(t);
  fs.writeFileSync(h.keys.file, '{bad');
  const before = [fs.readFileSync(h.keys.file), fs.readFileSync(h.registry.file)];
  await assert.rejects(h.sync.cancel(h.record.id), error => error.code === 'storage_unavailable' && /原文件未改动/.test(error.message));
  assert.deepEqual([fs.readFileSync(h.keys.file), fs.readFileSync(h.registry.file)], before);
  assert.equal(h.calls.length, 0); assert.equal(h.stopped(), false);
});

test('撤销成功后本机写失败不冒充清理完成，再试可收尾', async t => {
  const h = fixture(t), write = h.keys.write.bind(h.keys);
  h.keys.write = () => { throw Error('fixture disk failure'); };
  await assert.rejects(h.sync.cancel(h.record.id), error => error.code === 'cleanup_failed' && /已收回/.test(error.message));
  assert.equal(h.registry.list()[0].revoked, undefined); assert.equal(h.keys.read()['member-a'].viewKey, key);
  h.keys.write = write; await h.sync.cancel(h.record.id);
  assert.equal(h.keys.read()['member-a'], undefined); assert.equal(h.registry.list()[0].revoked, true);
});

test('退出App碰上在途取消失败也完成shutdown等待，不阻断后续设备清理', async t => {
  const gate = deferred(), h = fixture(t, { revoke: async () => { await gate.promise; throw Error('fixture shutdown refusal'); } });
  const cancellation = assert.rejects(h.sync.cancel(h.record.id), error => error.code === 'revoke_failed');
  await Promise.resolve(); await Promise.resolve(); const closing = h.sync.destroy(); gate.resolve(); await closing; await cancellation;
  assert.equal(h.stopped(), false); assert.equal(h.registry.list()[0].revoked, undefined);
});

test('主设备显示名文件坏了只报该名字读取失败，不拖垮本机和其他设备清单、不覆原件', async t => {
  const h = fixture(t), address = 'https://main.example', file = path.join(h.root, 'device-link-names.json');
  h.devices.link = { id: 'link-main', address, device: () => ({ id: 'link-main', kind: 'link', role: 'main', name: 'original-host', state: 'ready' }), stop: async () => {} };
  fs.writeFileSync(file, '{bad');
  const listed = h.devices.listDevices(h.event); assert.ok(listed.some(device => device.kind === 'local')); assert.ok(listed.some(device => device.id === h.other.id));
  assert.equal(listed.find(device => device.id === 'link-main').name, 'original-host'); assert.match(listed.find(device => device.id === 'link-main').detail, /读不到/);
  assert.throws(() => h.devices.renameDevice(h.event, 'link-main', '不能覆盖'), /未改动原文件/); assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
});

test('旧记录保留时新码换的新钥匙建新一行，不复用旧id', async t => {
  const h = fixture(t); await h.sync.cancel(h.record.id); h.devices.updateMember = async () => {};
  h.active(['member-b', 'member-fresh']); h.offer([{ id: 'fresh-offer', deviceId: 'member-fresh', name: '重新关联的这台', address: h.record.address, viewKey: 'a'.repeat(43) }]);
  await h.sync.refresh(); const fresh = h.registry.list().find(record => record.deviceKeyId === 'member-fresh');
  assert.ok(fresh); assert.notEqual(fresh.id, h.record.id); assert.equal(fresh.revoked, undefined); assert.equal(h.registry.list().find(record => record.id === h.record.id).revoked, true);
});

test('活的已关联设备仍拒普通断开和删掉，角色人话说对', async t => {
  const h = fixture(t);
  await assert.rejects(h.devices.removeDevice(h.event, h.record.id), /已关联设备.*取消关联这台/);
  await assert.rejects(h.devices.setDeviceEnabled(h.event, h.record.id, false), /已关联设备/);
});

test('正在对账时取消排在它后面，期间新refresh不抢跑', async t => {
  const h = fixture(t), gate = deferred(); let runs = 0;
  const original = h.sync.run.bind(h.sync);
  h.sync.run = async () => { runs++; await gate.promise; return original(); };
  const refreshing = h.sync.refresh(); const cancel = h.sync.cancel(h.record.id);
  assert.equal(h.sync.refresh(), cancel); assert.equal(runs, 1);
  gate.resolve(); await refreshing; await cancel;
  assert.equal(h.registry.list()[0].revoked, true); assert.equal(h.keys.read()['member-a'], undefined); assert.equal(runs, 1);
});
