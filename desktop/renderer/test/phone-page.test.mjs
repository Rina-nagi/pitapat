import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { deviceHarness } from './device-harness.mjs';
import { controlNodes as nodes } from './control-fixture.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), qrFactory = require('qrcode-generator');
const text = node => ['string', 'number'].includes(typeof node) ? String(node) : React.Children.toArray(node?.props?.children).map(text).join('');
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const base = 'https://fixture.tail-example.ts.net/m/';
const fixtures = [{ id: 'one', name: '日常手机', createdAt: '2026-10-18T01:00:00Z', connected: true, pushEnabled: false }, { id: 'two', name: '备用手机', createdAt: '2026-10-17T01:00:00Z', connected: false, pushEnabled: true }];
const compiled = new Map();
function mount(file, env) {
  if (!compiled.has(file)) compiled.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const slots = []; let cursor = 0, effects = [];
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
    useMemo(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((d, n) => d !== prior.deps[n])) slots[i] = { deps, value: fn() }; return slots[i].value; },
    useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((d, n) => d !== prior.deps[n])) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const overlays = overlayFixture(hooks, effect => effects.push(effect), { setTimeout, clearTimeout, ...env });
  const module = { exports: {} };
  vm.runInNewContext(compiled.get(file), { ...themeEnvironment, module, exports: module.exports, URL, AbortController, require: name => name === 'react' ? overlays.react : require(name), ...overlays.environment });
  return { exports: module.exports, render(props, Component = module.exports.default) { cursor = 0; effects = []; const tree = overlays.render(Component(props)); for (const node of nodes(tree)) if (node.type === 'dialog' && node.props.ref) node.props.ref.current ||= { showModal() {}, close() {} }; effects.forEach(fn => fn()); return tree; }, close() { for (const slot of slots) slot?.cleanup?.(); overlays.close(); } };
}
async function fixture(t, serveState = 'ready', remote) {
  let now = Date.parse('2026-10-18T10:00:00Z'), serial = 0;
  const timers = new Map(), calls = [], copied = [], state = { serve: { state: serveState, url: ['not-installed', 'not-running', 'error', 'none'].includes(serveState) ? null : remote ? 'https://remote.tail-example.ts.net:32443' : base, detail: '', message: '' }, phones: fixtures.map(x => ({ ...x })), code: { state: 'none', expiresAt: null, phone: null } };
  let hubListener;
  const homeState = { serve: { state: 'ready', url: base }, phones: fixtures.map(x => ({ ...x })), homeId: remote?.homeId ?? 'local', identity: remote && Object.hasOwn(remote, 'identity') ? remote.identity : 'fixture-roster-machine' };
  const home = { deviceId: 'local', device: () => ({ id: 'local', kind: 'local', name: '家' }), bridge: { getPhoneServeStatus: async () => homeState.serve }, api: async (route, options = {}) => {
    calls.push({ target: 'home', route, ...options });
    if (route === '/api/phone/phones') return homeState.listReply ? homeState.listReply() : { phones: homeState.phones };
    if (route === '/api/phone/offers') return homeState.offerReply ? homeState.offerReply() : { id: 'fixture-offer' };
    throw new Error('unexpected home route');
  } };
  const client = { deviceId: remote ? 'remote' : 'local', device: () => ({ id: remote ? 'remote' : 'local', kind: remote ? 'ssh' : 'local', name: remote ? '远端样张' : '家' }), bridge: {
    getHub: async () => ({ ok: true, value: homeState.hub || { homeDeviceId: homeState.homeId } }),
    onHubEvent: listener => { hubListener = listener; return () => { hubListener = null; }; },
    getPhoneDoor: async () => state.statusReply ? state.statusReply() : state.serve,
    openPhoneDoor: async () => { calls.push({ method: 'open' }); return state.openReply ? state.openReply() : state.serve = { state: 'ready', url: 'https://remote.tail-example.ts.net:32443', message: '' }; },
    getPhoneServeStatus: async () => state.statusReply ? state.statusReply() : state.serve,
    enablePhoneServe: async () => { calls.push({ method: 'enable' }); if (state.enableReply) return state.enableReply(); return state.serve = { state: 'ready', url: base, detail: '' }; },
  }, api: async (route, options = {}) => {
    calls.push({ target: remote ? 'remote' : 'local', route, ...options });
    if (route === '/api/home-group') return { device: homeState.identity };
    if (route === '/api/phone/phones' && !options.method) { if (state.listReply) return state.listReply(); return { phones: state.phones.map(x => ({ ...x })) }; }
    if (route === '/api/phone/codes' && options.method === 'POST') { if (state.createReply) return state.createReply(); const expiresAt = new Date(now + 600000 + serial++).toISOString(); state.code = { state: 'live', expiresAt, phone: null }; state.issued = { code: 'fixture-code-' + serial, expiresAt }; return { ...state.issued }; }
    if (route === '/api/phone/codes/current') return state.currentReply ? state.currentReply() : { ...state.code };
    if (route.startsWith('/api/phone/phones/') && options.method === 'DELETE') { if (state.deleteReply) return state.deleteReply(); state.phones = state.phones.filter(phone => phone.id !== decodeURIComponent(route.split('/').at(-1))); return { ok: true }; }
    throw new Error('unexpected fixture route');
  } };
  const env = { Date: class extends Date { static now() { return now; } }, navigator: { clipboard: { async writeText(value) { if (state.copyReply) await state.copyReply(); copied.push(value); } } }, setInterval(fn, ms) { const id = ++serial; timers.set(id, { fn, ms }); return id; }, clearInterval(id) { timers.delete(id); } };
  const h = mount('../src/PhonePage.jsx', env), deviceClient = id => id === 'remote' ? client : home;
  const props = { client, devices: [home.device(), { id: 'remote', kind: 'ssh' }], deviceClient }, render = () => h.render(props);
  t.after(h.close); render(); await flush();
  return { h, props, client, state, calls, copied, timers, env, render, home, homeState, emitHub() { hubListener(homeState.hub || { homeDeviceId: homeState.homeId }); }, offer() { return nodes(render()).find(n => n.type?.name === 'PhoneOffer')?.props.offer; }, button(label) { return nodes(render()).find(n => n.type === 'button' && (text(n) === label || n.props['aria-label'] === label)); }, dialog() { return nodes(render()).find(n => n.type?.name === 'PhoneConfirmDialog'); }, async click(label) { const button = this.button(label); assert.ok(button, label); await button.props.onClick(); await flush(); return render(); }, async tick(ms) { now += ms; for (const timer of [...timers.values()]) if (timer.ms <= ms) timer.fn(); await flush(); return render(); } };
}

test('Dashboard picks a connected device before opening its existing phone page', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  const card = id => h.nodes(id).find(n => n.type === 'button' && n.props.className === 'dashboard-card' && text(n).startsWith('手机配对'));
  const page = id => h.nodes(id).find(n => n.type?.name === 'PhonePage');
  const chooser = id => h.nodes(id).find(n => n.type?.name === 'PhonePairingDevices');
  const rows = id => nodes(chooser(id).type(chooser(id).props)).filter(n => n.type === 'li').map(text);
  card('A').props.onClick();
  assert.equal(page('A'), undefined);
  assert.equal(page('B'), undefined);
  assert.deepEqual(rows('A'), ['A连着', 'B连着']);
  const choose = chooser('A').props.onChoose;
  await h.state('B', 'offline');
  assert.deepEqual(rows('A'), ['A连着']);
  choose('B');
  assert.match(chooser('A').props.error, /重新选择/);
  assert.equal(page('B'), undefined);
  await h.state('B', 'ready');
  choose('B');
  assert.equal(page('A'), undefined);
  assert.equal(page('B').props.client.deviceId, 'B');
  h.nodes('B').find(n => n.type === 'button' && n.props['aria-label'] === '返回').props.onClick();
  assert.ok(card('B'));
  assert.equal(page('B'), undefined);
  card('B').props.onClick();
  chooser('B').props.onChoose('B');
  h.nodes('B'); // Apply the DeviceHost navigation effect before reading the next render.
  assert.equal(page('B').props.client.deviceId, 'B');
});

for (const state of ['not-installed', 'not-running', 'off', 'stale', 'conflict', 'error']) test(`Serve ${state}: clear next step and cannot generate a code even through its handler`, async t => {
  const f = await fixture(t, state), button = f.button('生成配对二维码');
  assert.equal(button.props.disabled, true); await button.props.onClick(); await flush();
  assert.equal(f.calls.some(c => c.method === 'POST'), false); assert.ok(text(f.render()).includes('重新检查'));
  assert.equal(!!(f.button('帮我开') || f.button('帮我更新入口')), ['off', 'stale'].includes(state));
});

test('enable requires confirmation with exact address and cancel makes no native call', async t => {
  const f = await fixture(t, 'off'); await f.click('帮我开'); assert.equal(f.calls.some(c => c.method === 'enable'), false);
  let dialog = f.dialog(); assert.equal(dialog.props.confirmation.url, base); dialog.props.onCancel(); assert.equal(f.dialog(), undefined);
  await f.click('帮我开'); await f.dialog().props.onConfirm(); await flush(); assert.equal(f.calls.filter(c => c.method === 'enable').length, 1); assert.equal(f.button('生成配对二维码').props.disabled, false);
});

test('enable confirmation refuses an address changed during polling and cannot overwrite a conflict', async t => {
  const f = await fixture(t, 'off'); await f.click('帮我开'); f.state.serve = { state: 'conflict', url: base, detail: '' }; await f.tick(5000);
  await f.dialog().props.onConfirm(); assert.equal(f.calls.some(c => c.method === 'enable'), false); assert.equal(f.dialog(), undefined);
});

test('code produces the exact QR value and copy link, counts down to zero and removes the QR', async t => {
  const f = await fixture(t); await f.click('生成配对二维码');
  const qr = () => nodes(f.render()).find(n => n.type?.name === 'PhoneQRCode');
  const value = qr().props.value; assert.match(value, /^https:\/\/fixture\.tail-example\.ts\.net\/m\/#pair=fixture-code-\d+$/);
  assert.equal(nodes(f.render()).find(n => n.type === 'input').props.value, value);
  await f.click('复制链接'); assert.deepEqual(f.copied, [value]); assert.match(text(f.render()), /复制链接已复制/);
  await f.tick(601000); assert.match(text(f.render()), /过期了/); assert.equal(qr(), undefined); assert.ok(f.button('再出一个码'));
});

test('web front origin: a bad address issues nothing, a good one is sent with the code, and the code is shown on its own', async t => {
  const f = await fixture(t), field = () => nodes(f.render()).find(n => n.type === 'input' && n.props.id === 'phone-web-origin-local');
  field().props.onChange({ target: { value: 'http://example.com/app' } }); await f.click('生成配对二维码');
  const alert = () => nodes(f.render()).find(n => n.type === 'p' && n.props.role === 'alert');
  assert.equal(f.calls.some(c => c.route === '/api/phone/codes'), false); assert.match(text(alert()), /要填 https:\/\/ 开头/); assert.equal(field().props['aria-invalid'], true);
  field().props.onChange({ target: { value: ' https://front.example.com/ ' } }); assert.equal(alert(), undefined);
  await f.click('生成配对二维码');
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.find(c => c.route === '/api/phone/codes').body)), { origin: 'https://front.example.com' });
  assert.equal(field(), undefined);
  const inputs = nodes(f.render()).filter(n => n.type === 'input').map(n => n.props.value);
  assert.deepEqual(inputs.slice(1), [f.state.issued.code]); assert.ok(inputs[0].endsWith('#pair=' + f.state.issued.code));
});

test('web front origin left empty sends no body, as before', async t => {
  const f = await fixture(t); await f.click('生成配对二维码');
  assert.equal(f.calls.find(c => c.route === '/api/phone/codes').body, undefined);
});

test('QR grid encodes the complete pairing URL with four white modules and React SVG rather than HTML injection', t => {
  const h = mount('../src/PhoneQRCode.jsx', {}); t.after(h.close); const link = base + '#pair=fixture-code';
  const shape = h.exports.phoneQrShape(link), qr = qrFactory(0, 'M'); qr.addData(link, 'Byte'); qr.make();
  const expected = []; for (let y = 0; y < qr.getModuleCount(); y++) for (let x = 0; x < qr.getModuleCount(); x++) if (qr.isDark(y, x)) expected.push(`M${x + 4} ${y + 4}h1v1h-1z`);
  assert.equal(shape.path, expected.join('')); assert.equal(shape.size, qr.getModuleCount() + 8);
  const tree = h.render({ value: link }); assert.equal(tree.type, 'svg'); assert.equal(nodes(tree).some(n => n.props.dangerouslySetInnerHTML), false);
});

test('used code reports the exact paired phone, hides QR and refreshes phones', async t => {
  const f = await fixture(t); await f.click('生成配对二维码');
  f.state.code = { ...f.state.code, state: 'used', phone: { id: 'new', name: '刚配的手机' } }; f.state.phones.push({ ...fixtures[0], id: 'new', name: '刚配的手机' });
  await f.tick(2000); assert.match(text(f.render()), /刚配的手机 配上了/); assert.equal(nodes(f.render()).some(n => n.type?.name === 'PhoneQRCode'), false);
  assert.ok(f.button('收回刚配的手机')); assert.deepEqual([...f.timers.values()].map(v => v.ms), [5000]);
});

test('server expiry removes QR; regenerating uses a new link and does not restore the previous one on failure', async t => {
  const f = await fixture(t); await f.click('生成配对二维码'); const first = nodes(f.render()).find(n => n.type === 'input').props.value;
  f.state.code.state = 'expired'; await f.tick(2000); assert.match(text(f.render()), /过期了/);
  await f.click('再出一个码'); const second = nodes(f.render()).find(n => n.type === 'input').props.value; assert.notEqual(second, first);
  f.state.createReply = () => { throw new Error('private upstream details'); }; await f.click('再出一个码'); assert.equal(nodes(f.render()).some(n => n.type === 'input' && n.props.readOnly), false); assert.match(text(f.render()), /没能生成/); assert.doesNotMatch(text(f.render()), /private upstream/);
});

test('a different current-code generation or backend restart is never mistaken for this code being used', async t => {
  for (const state of ['none', 'used']) {
    const f = await fixture(t); await f.click('生成配对二维码'); f.state.code = { state, expiresAt: state === 'none' ? null : '2026-10-19T00:00:00Z', phone: { id: 'other', name: '另一台' } };
    await f.tick(2000); assert.match(text(f.render()), /失效或被新的码替换/); assert.doesNotMatch(text(f.render()), /另一台 配上了/);
  }
});

test('phone list shows dates and independent connected/push fields, polls at five seconds and has an empty state', async t => {
  const f = await fixture(t); let rows = nodes(f.render()).filter(n => n.type === 'tr');
  assert.match(text(rows[1]), /日常手机.*连着.*没开/); assert.match(text(rows[2]), /备用手机.*没连着.*开着/); assert.match(text(rows[1]), /2026/);
  const before = f.calls.length; await f.tick(5000); assert.ok(f.calls.length > before);
  f.state.phones = []; await f.tick(5000); assert.match(text(f.render()), /目前没有配对的手机/);
  f.state.listReply = () => { throw new Error(); }; await f.tick(5000); assert.match(text(f.render()), /上次读取时没有配对的手机，当前暂时无法确认/); assert.doesNotMatch(text(f.render()), /目前没有配对的手机/);
});

test('switching devices drops the late phone list and door from the old device', async t => {
  const f = await fixture(t), oldPhones = deferred(), oldDoor = deferred();
  f.state.listReply = () => oldPhones.promise;
  f.state.statusReply = () => oldDoor.promise;
  await f.tick(5000);
  const oldRequest = f.calls.at(-1);
  const next = { ...f.client, deviceId: 'new', bridge: { ...f.client.bridge, getPhoneServeStatus: async () => ({ state: 'ready', url: base }) }, api: async () => ({ phones: [{ ...fixtures[0], name: '新设备的手机' }] }) };
  const props = { ...f.props, client: next };
  f.h.render(props); await flush();
  assert.equal(oldRequest.signal.aborted, true);
  assert.match(text(f.h.render(props)), /新设备的手机/);
  oldPhones.resolve({ phones: [{ ...fixtures[0], name: '旧设备迟到的手机' }] });
  oldDoor.resolve({ state: 'ready', url: 'https://old.tail-example.ts.net/m/' });
  await flush();
  const result = text(f.h.render(props));
  assert.match(result, /新设备的手机/); assert.doesNotMatch(result, /旧设备迟到的手机|old\.tail-example/);
});

test('revoke never deletes before confirmation, cancel preserves rows and confirm deletes only the selected phone', async t => {
  const f = await fixture(t); await f.click('收回备用手机'); assert.equal(f.calls.some(c => c.method === 'DELETE'), false, 'revoke must ask before DELETE');
  assert.equal(f.dialog().props.confirmation.phone.id, 'two'); f.dialog().props.onCancel(); assert.ok(f.button('收回备用手机'));
  await f.click('收回备用手机'); await f.dialog().props.onConfirm(); await flush(); assert.deepEqual(f.calls.filter(c => c.method === 'DELETE').map(c => c.route), ['/api/phone/phones/two']);
  assert.equal(f.button('收回备用手机'), undefined); assert.ok(f.button('收回日常手机')); assert.match(text(f.render()), /备用手机已收回/);
});

test('failed revoke preserves the phone and reports uncertainty, not false success', async t => {
  const f = await fixture(t); f.state.deleteReply = () => { throw new Error('failure'); }; await f.click('收回备用手机'); await f.dialog().props.onConfirm(); await flush();
  assert.ok(f.button('收回备用手机')); assert.match(text(f.render()), /可能仍能访问/); assert.doesNotMatch(text(f.render()), /备用手机已收回/);
});

test('list read failure keeps names but makes connection and push states unknown', async t => {
  const f = await fixture(t); f.state.listReply = () => { throw new Error(); }; await f.tick(5000); assert.match(text(f.render()), /暂时读不到/);
  const row = nodes(f.render()).filter(n => n.type === 'tr')[1]; assert.match(text(row), /日常手机.*暂时未知.*暂时未知/);
});

test('pending generate and revoke operations are locked synchronously against double clicks', async t => {
  const f = await fixture(t), create = deferred(); f.state.createReply = () => create.promise;
  const generate = f.button('生成配对二维码').props.onClick; const a = generate(), b = generate(); assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  create.resolve({ code: 'fixture-late', expiresAt: '2026-10-18T10:10:00Z' }); await Promise.all([a, b]);
  const deletion = deferred(); f.state.deleteReply = () => deletion.promise; await f.click('收回备用手机'); const confirm = f.dialog().props.onConfirm, c = confirm(), d = confirm();
  assert.equal(f.calls.filter(c => c.method === 'DELETE').length, 1); deletion.resolve({ ok: true }); await Promise.all([c, d]);
});

test('late old code polling cannot consume a newly generated code', async t => {
  const f = await fixture(t); await f.click('生成配对二维码'); const old = { ...f.state.code, state: 'used', phone: { id: 'old', name: '旧手机' } }, read = deferred();
  f.state.currentReply = () => read.promise; await f.tick(2000); await f.click('再出一个码'); read.resolve(old); await flush();
  assert.ok(nodes(f.render()).some(n => n.type?.name === 'PhoneQRCode')); assert.doesNotMatch(text(f.render()), /旧手机 配上了/);
});

test('leaving the page clears all timers, aborts requests and ignores late generation', async t => {
  const f = await fixture(t); await f.click('生成配对二维码'); assert.deepEqual([...f.timers.values()].map(t => t.ms).sort((a,b) => a-b), [1000,2000,5000]);
  const pending = deferred(); f.state.createReply = () => pending.promise; const click = f.button('再出一个码').props.onClick(); f.h.close();
  assert.equal(f.timers.size, 0); assert.equal(f.calls.at(-1).signal.aborted, true);
  pending.resolve({ code: 'fixture-after-close', expiresAt: '2026-10-18T10:10:00Z' }); await click; assert.equal(f.timers.size, 0);
});

test('Serve losing readiness hides an existing QR and blocks further generation', async t => {
  const f = await fixture(t); await f.click('生成配对二维码'); f.state.serve = { state: 'stale', url: base, detail: '' }; await f.tick(5000);
  assert.equal(nodes(f.render()).some(n => n.type?.name === 'PhoneQRCode'), false); assert.equal(f.button('生成配对二维码').props.disabled, true);
});

test('remote door opens through its own bridge and sends the exact code options and residence card to home', async t => {
  const f = await fixture(t, 'none', {});
  assert.equal(f.button('生成配对二维码'), undefined);
  assert.equal(f.offer().canSend, false);
  await f.click('开'); f.offer().select('one');
  assert.equal(f.calls.filter(call => call.method === 'open').length, 1);
  assert.equal(f.offer().canSend, true);
  await f.offer().send();
  const code = f.calls.find(call => call.route === '/api/phone/codes');
  assert.equal(code.target, 'remote');
  assert.deepEqual(JSON.parse(JSON.stringify(code.body)), { origin: 'https://fixture.tail-example.ts.net', name: '日常手机', homePhoneId: 'one' });
  const card = f.calls.find(call => call.route === '/api/phone/offers');
  assert.equal(card.target, 'home');
  assert.deepEqual(JSON.parse(JSON.stringify(card.body)), { phoneId: 'one', deviceName: '远端样张', url: 'https://remote.tail-example.ts.net:32443', code: f.state.issued.code, expiresAt: f.state.issued.expiresAt, residenceDevice: 'fixture-roster-machine' });
  assert.match(f.offer().notice, /打开日常手机上的 Pitapat.*连上/);
});

test('a hub locked by a hand-written external home delivers the card to this computer even over a stale hub choice; a linked or unreadable home never guesses', async t => {
  const f = await fixture(t, 'ready', {});
  for (const homeKind of ['mousecrew', null]) for (const homeDeviceId of [null, 'local']) {
    f.homeState.hub = { homeDeviceId, locked: { reason: 'hand_written_config', homeKind } };
    f.emitHub(); await flush();
    assert.match(f.offer().readError, /无法确定家是哪台设备/, `${homeKind} ${homeDeviceId}`); assert.equal(f.offer().canSend, false);
  }
  f.homeState.hub = { homeDeviceId: 'remote', locked: { reason: 'hand_written_config', homeKind: 'external' } };
  f.emitHub(); await flush(); f.offer().select('one');
  assert.equal(f.offer().readError, ''); assert.equal(f.offer().canSend, true);
  await f.offer().send();
  assert.equal(f.calls.find(call => call.route === '/api/phone/offers')?.target, 'home');
});

test('remote empty phone list points to sending a card, not to a nonexistent QR button', async t => {
  const f = await fixture(t, 'ready', {}); f.state.phones = []; await f.click('重新检查');
  assert.match(text(f.render()), /从上面选手机递一张连接卡/); assert.ok(!text(f.render()).includes('生成二维码后用手机扫码'));
  assert.equal(f.button('生成配对二维码'), undefined);
});

test('home door off or unreadable cannot issue a target code or deliver a card', async t => {
  const f = await fixture(t, 'ready', {});
  for (const serve of [{ state: 'off', url: base }, { state: 'ready', url: 'invalid' }]) {
    f.homeState.serve = serve; await f.tick(5000); f.offer().select('one');
    assert.equal(f.offer().canSend, false); await f.offer().send();
  }
  assert.equal(f.calls.some(call => call.method === 'POST'), false);
});

test('null self-reported residence is omitted and a failed delivery is not reported as success', async t => {
  const f = await fixture(t, 'ready', { identity: null });
  f.offer().select('one'); f.homeState.offerReply = () => { throw new Error('卡没有送到家'); };
  await f.offer().send();
  const body = f.calls.find(call => call.route === '/api/phone/offers').body;
  assert.equal(Object.hasOwn(body, 'residenceDevice'), false);
  assert.equal(f.offer().notice, ''); assert.match(f.offer().sendError, /卡没有送到家/);
  assert.equal(f.offer().pending, false); assert.equal(f.offer().selected, 'one'); assert.equal(f.offer().canSend, true);
});

test('when the selected remote is home, first pairing uses that C door as a QR link', async t => {
  const f = await fixture(t, 'ready', { homeId: 'remote' });
  assert.equal(f.offer(), undefined); await f.click('生成配对二维码');
  const qr = nodes(f.render()).find(n => n.type?.name === 'PhoneQRCode');
  assert.match(qr.props.value, /^https:\/\/remote\.tail-example\.ts\.net:32443\/m\/#pair=/);
  assert.equal(f.calls.some(call => call.target === 'home'), false);
});

test('sending a card locks before the first await so a double click issues only one code', async t => {
  const f = await fixture(t, 'ready', {}), pair = deferred();
  f.state.createReply = () => pair.promise; f.offer().select('one');
  const send = f.offer().send, a = send(), b = send(); await flush();
  assert.equal(f.calls.filter(call => call.route === '/api/phone/codes').length, 1);
  pair.resolve({ code: 'fixture-pending', expiresAt: '2026-10-18T10:10:00Z' }); await Promise.all([a, b]);
  assert.equal(f.calls.filter(call => call.route === '/api/phone/offers').length, 1);
});

test('changing home or leaving during code generation does not forward a late card', async t => {
  for (const action of ['change-home', 'leave']) {
    const f = await fixture(t, 'ready', {}), pair = deferred();
    f.state.createReply = () => pair.promise; f.offer().select('one');
    const sending = f.offer().send(); await flush();
    if (action === 'change-home') { f.homeState.homeId = 'remote'; f.emitHub(); } else f.h.close();
    pair.resolve({ code: 'fixture-late-offer', expiresAt: '2026-10-18T10:10:00Z' }); await sending;
    assert.equal(f.calls.some(call => call.route === '/api/phone/offers'), false);
  }
});

test('remote list resolves homePhoneId, cancel preserves access, and confirmation deletes only on the selected target', async t => {
  const f = await fixture(t, 'ready', {});
  f.state.phones = [{ ...fixtures[0], id: 'only-on-target', name: '旧远端名字', homePhoneId: 'one' }];
  await f.click('重新检查'); assert.ok(text(f.render()).includes('日常手机')); assert.ok(!text(f.render()).includes('旧远端名字'));
  await f.click('收回日常手机'); assert.match(text(f.render()), /家和其他设备上的连接、家发的推送都保留/);
  await f.click('取消'); assert.equal(f.calls.some(call => call.method === 'DELETE'), false);
  await f.click('收回日常手机'); await f.click('只从这台收回');
  const deletes = f.calls.filter(call => call.method === 'DELETE'); assert.equal(deletes.length, 1);
  assert.equal(deletes[0].target, 'remote'); assert.equal(deletes[0].route, '/api/phone/phones/only-on-target');
  assert.equal(f.homeState.phones.length, 2); assert.match(text(f.render()), /其他设备不受影响/);
});

test('remote door failure shows the exact operator message and a selectable command without claiming it opened', async t => {
  const f = await fixture(t, 'none', {});
  const message = '请在那台运行 sudo tailscale set --operator=$USER 后重试。';
  f.state.openReply = () => ({ state: 'no-operator', url: null, message }); await f.click('开');
  assert.ok(text(f.render()).includes(message)); assert.equal(f.offer().canSend, false);
  assert.ok(nodes(f.render()).some(n => n.type === 'input' && n.props.readOnly && n.props.value === 'sudo tailscale set --operator=$USER'));
});

test('confirmation dialog spells out private access and immediate disconnection and safely cancels Escape', t => {
  const h = mount('../src/PhoneConfirmDialog.jsx', { document: { activeElement: { focus() {} } } }); t.after(h.close);
  let cancelled = 0; const props = { confirmation: { kind: 'enable', url: base }, onCancel: () => cancelled++, onConfirm() {}, pending: false };
  let tree = h.render(props); assert.match(text(tree), /只有你自己的 Tailscale.*不向公网开放/); assert.ok(text(tree).includes(base)); tree.props.onCancel({ preventDefault() {} }); assert.equal(cancelled, 1);
  tree = h.render({ ...props, confirmation: { kind: 'revoke', phone: { name: '备用手机' } } }); assert.match(text(tree), /立刻断开.*推送也不再来.*重新扫码/);
});
