import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTerminalStore, terminalError, terminalOffline, DEVICE_TERMINAL_OWNER, deviceTerminalOffline } from '../src/terminalState.js';
import { openWithStyleNonce } from '../src/terminalStyleNonce.js';
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture(overrides = {}, getDevice) {
  let listener, subscriptions = 0, removals = 0, serial = 0;
  const calls = { open: [], write: [], resize: [], close: [] };
  const bridge = { onTerminalEvent(fn) { subscriptions++; listener = fn; return () => { removals++; listener = null; }; }, openTerminal: async args => { calls.open.push(args); return { id: `pty-${++serial}`, cwd: args.cwd, shell: '/bin/zsh' }; }, writeTerminal: async (...args) => calls.write.push(args), resizeTerminal: async (...args) => calls.resize.push(args), closeTerminal: async id => calls.close.push(id), ...overrides };
  const store = createTerminalStore(bridge, getDevice); store.connect();
  const open = async (id = 'a', cwd = '/fake/desk') => {
    store.show(id, cwd, id);
    const tab = store.tabs.get(store.windows.get(id).selected), surface = { output: '', disabled: true, write(data) { this.output += data; }, disable() { this.disabled = true; }, enable() { this.disabled = false; } };
    await store.attach(tab.key, surface, 80, 24); return { tab, surface };
  };
  return { store, calls, bridge, open, event: event => listener?.(event), counts: () => ({ subscriptions, removals }) };
}

for (const kind of ['local', 'ssh']) test(`login prefill uses a fresh ${kind} home terminal, exactly once and without Return`, async t => {
  const f = fixture({}, () => ({ kind, state: 'ready' })); t.after(() => f.store.dispose());
  const original = await f.open(DEVICE_TERMINAL_OWNER);
  const command = "'/fixture/with space/kiro-cli' login";
  const tab = f.store.prefill(DEVICE_TERMINAL_OWNER, 'Fixture device', command);
  assert.notEqual(tab.key, original.tab.key); assert.equal(f.calls.write.length, 0);
  const surface = { enable() {}, disable() {}, write() {} };
  await f.store.attach(tab.key, surface, 80, 24); await f.store.attach(tab.key, surface, 80, 24);
  assert.deepEqual(f.calls.open[1], { cols: 80, rows: 24, scope: 'device' });
  assert.deepEqual(f.calls.write, [[tab.id, command]]); assert.doesNotMatch(f.calls.write[0][1], /[\r\n]/);
  assert.equal(tab.initialInput, undefined); assert.equal(original.tab.status, 'running');
});
test('closed or failed prefilled terminal never injects the login command', async t => {
  const gate = deferred(), f = fixture({ openTerminal: () => gate.promise }); t.after(() => f.store.dispose());
  const tab = f.store.prefill(DEVICE_TERMINAL_OWNER, 'Fixture', '/fixture/kiro-cli login');
  const pending = f.store.attach(tab.key, { enable() {}, disable() {} }, 80, 24);
  await f.store.close(tab.key); gate.resolve({ id: 'late-pty' }); await pending;
  assert.deepEqual(f.calls.write, []); assert.deepEqual(f.calls.close, ['late-pty']);
  const g = fixture({ openTerminal: async () => { throw Object.assign(Error('fixture'), { code: 'spawn_failed' }); } }); t.after(() => g.store.dispose());
  const failed = g.store.prefill(DEVICE_TERMINAL_OWNER, 'Fixture', '/fixture/kiro-cli login');
  await g.store.attach(failed.key, { enable() {}, disable() {} }, 80, 24);
  assert.equal(failed.status, 'ended'); assert.match(failed.error, /终端起不来/); assert.deepEqual(g.calls.write, []);
});

for (const [label, device, offline] of [
  ['local', { kind: 'local', state: 'ready' }, false],
  ['remote ready', { kind: 'ssh', state: 'ready' }, false],
  ['remote offline', { kind: 'ssh', state: 'offline' }, true],
  ['remote backend down', { kind: 'ssh', state: 'backend_down' }, false],
]) test(`device terminal connection gating: ${label}`, () => {
  assert.equal(deviceTerminalOffline(device), offline);
});

for (const [label, state, exitCode, disconnected] of [
  ['ordinary exit', 'ready', 0, false], ['remote cd failed', 'ready', 2, false],
  ['device event arrives first', 'offline', 1, true], ['SSH exit arrives first', 'ready', 255, true],
  ['disabled', 'disabled', 0, true], ['removed', null, 1, true],
  ['backend down is not SSH disconnected', 'backend_down', 0, false],
  ['polling check is not SSH disconnected', 'connecting', 0, false],
]) test(`remote terminal exit classification: ${label}`, async () => {
  let device = { kind: 'ssh', state: 'ready' }; const f = fixture({}, () => device), a = await f.open();
  f.event({ id: a.tab.id, type: 'data', data: 'remote output' }); device = state ? { kind: 'ssh', state } : undefined;
  f.event({ id: a.tab.id, type: 'exit', exitCode });
  assert.equal(a.tab.status, 'ended'); assert.equal(a.surface.disabled, true); assert.equal(a.surface.output, 'remote output');
  assert.equal(a.tab.error.includes('和那台设备的连接断了'), disconnected); assert.equal(a.tab.exitCode, exitCode);
  f.store.write(a.tab.key, 'not sent'); await flush(); assert.deepEqual(f.calls.write, []); f.store.dispose();
});

test('local exit 255 is ordinary; remote late open routes early SSH exit and output', async () => {
  const f = fixture({}, () => ({ kind: 'local', state: 'ready' })), a = await f.open(); f.event({ id: a.tab.id, type: 'exit', exitCode: 255 }); assert.equal(a.tab.error, ''); f.store.dispose();
  const held = deferred(), g = fixture({ openTerminal: () => held.promise }, () => ({ kind: 'ssh', state: 'ready' })); const pending = g.open();
  g.event({ id: 'early', type: 'data', data: 'connection closed' }); g.event({ id: 'early', type: 'exit', exitCode: 255 }); held.resolve({ id: 'early' });
  const b = await pending; assert.equal(b.surface.output, 'connection closed'); assert.match(b.tab.error, /连上以后可以重新开/); assert.equal(b.tab.status, 'ended'); g.store.dispose();
});

test('only the local device owner requests home; backend changes preserve its live terminal and repeat opens reuse it', async () => {
  let device = { kind: 'local', state: 'ready' };
  const f = fixture({}, () => device);
  const a = await f.open(DEVICE_TERMINAL_OWNER, null);
  assert.deepEqual(f.calls.open, [{ cols: 80, rows: 24, scope: 'device' }]);
  assert.equal(a.tab.status, 'running');
  for (const state of ['backend_down', 'connecting', 'offline', 'disabled', 'ready', undefined]) {
    device = { ...device, state }; assert.equal(deviceTerminalOffline(device), false);
    f.store.hide(DEVICE_TERMINAL_OWNER); await f.open(DEVICE_TERMINAL_OWNER, null);
    f.store.write(a.tab.key, 'pwd\r'); await flush();
    assert.equal(a.tab.status, 'running'); assert.equal(f.store.tabs.size, 1); assert.equal(f.calls.open.length, 1);
  }
  assert.equal(f.calls.write.length, 6); assert.deepEqual(f.calls.close, []);
  await f.open('window', null);
  assert.deepEqual(f.calls.open[1], { cols: 80, rows: 24, scope: 'device' }); f.store.dispose();
  const remote = fixture({}, () => ({ kind: 'ssh', state: 'ready' }));
  await remote.open(DEVICE_TERMINAL_OWNER, null);
  assert.deepEqual(remote.calls.open, [{ cols: 80, rows: 24, scope: 'device' }]); remote.store.dispose();
  assert.equal(deviceTerminalOffline(undefined), true);
});

test('open once in owner directory, one subscription; two tabs and two windows route output and input independently', async () => {
  const f = fixture(); f.store.connect();
  const a = await f.open();
  f.store.add('a'); const b = await f.open(); const c = await f.open('b', '/fake/other');
  assert.equal(f.counts().subscriptions, 1); assert.equal(f.calls.open.length, 3);
  assert.equal(f.calls.open[0].cwd, undefined); assert.equal(f.calls.open[2].cwd, undefined);
  f.event({ id: a.tab.id, type: 'data', data: '甲' }); f.event({ id: b.tab.id, type: 'data', data: '乙' }); f.event({ id: c.tab.id, type: 'data', data: '丙' });
  assert.equal(a.surface.output, '甲'); assert.equal(b.surface.output, '乙'); assert.equal(c.surface.output, '丙');
  f.store.write(b.tab.key, '中文\x03\x1b[A\t'); await flush(); assert.deepEqual(f.calls.write, [[b.tab.id, '中文\x03\x1b[A\t']]);
  f.store.resize(a.tab.key, 91, 27); await flush(); assert.deepEqual(f.calls.resize, [[a.tab.id, 91, 27]]);
  f.store.resize(a.tab.key, 91, 27); await flush(); assert.equal(f.calls.resize.length, 1);
  f.store.hide('a'); f.event({ id: a.tab.id, type: 'data', data: '后台输出' }); f.store.show('a', '/fake/desk', 'a');
  assert.equal(f.calls.open.length, 3); assert.equal(a.surface.output, '甲后台输出'); assert.equal(f.store.windows.get('a').selected, b.tab.key);
  f.store.hide('b'); assert.equal(f.store.visible('a'), true); assert.equal(f.store.visible('b'), false);
  f.store.show('b', '/fake/other', 'b'); assert.equal(f.calls.open.length, 3);
  f.store.dispose(); await flush(); assert.equal(f.counts().removals, 1); assert.equal(f.calls.close.length, 3);
});

test('exit preserves output and disables input; closing last tab returns to conversation', async () => {
  const f = fixture(), a = await f.open(); f.event({ id: a.tab.id, type: 'data', data: '保留' });
  f.event({ id: a.tab.id, type: 'exit', exitCode: 0, signal: 0 });
  assert.equal(a.tab.status, 'ended'); assert.equal(a.surface.disabled, true); assert.equal(a.surface.output, '保留');
  f.store.write(a.tab.key, 'not sent'); f.store.resize(a.tab.key, 100, 30); await flush();
  assert.equal(f.calls.write.length, 0); assert.equal(f.calls.resize.length, 0);
  await f.store.close(a.tab.key); assert.deepEqual(f.calls.close, [a.tab.id]); assert.equal(f.store.visible('a'), false); assert.equal(f.store.tabs.size, 0); f.store.dispose();
});

test('early data and exit before open response are routed, and resize during open is caught up', async () => {
  const held = deferred(), f = fixture({ openTerminal: () => held.promise });
  const pending = f.open(); const tab = [...f.store.tabs.values()][0];
  f.event({ id: 'early', type: 'data', data: 'prompt' }); f.store.resize(tab.key, 92, 30);
  held.resolve({ id: 'early' }); const a = await pending;
  await flush(); assert.equal(a.surface.output, 'prompt'); assert.deepEqual(f.calls.resize, [['early', 92, 30]]); f.store.dispose();
  const exit = deferred(), g = fixture({ openTerminal: () => exit.promise }); const opening = g.open();
  g.event({ id: 'gone', type: 'data', data: 'bye' }); g.event({ id: 'gone', type: 'exit', exitCode: 3 }); exit.resolve({ id: 'gone' });
  const b = await opening; assert.equal(b.surface.output, 'bye'); assert.equal(b.tab.status, 'ended'); assert.equal(b.surface.disabled, true); g.store.dispose();
});

test('close or unmount while opening closes the late PTY instead of reviving a tab', async () => {
  for (const unmount of [false, true]) {
    const held = deferred(), f = fixture({ openTerminal: () => held.promise }), pending = f.open();
    if (unmount) f.store.dispose(); else await f.store.close([...f.store.tabs.keys()][0]);
    held.resolve({ id: 'late' }); await pending; assert.deepEqual(f.calls.close, ['late']); assert.equal(f.store.tabs.size, 0); f.store.dispose();
  }
});

for (const [code, expected] of [['cwd_unavailable', /文件夹不在/], ['home_unavailable', /这台电脑的家目录打不开/], ['too_many', /太多/], ['spawn_failed', /终端起不来：specific reason/], ['device_offline', /那台设备没连上/], ['unknown_device', /那台设备已不在清单里/]]) test(`opening error ${code} stays recoverable`, async () => {
  const f = fixture({ openTerminal: async () => { throw Object.assign(Error('specific reason'), { code }); } });
  const a = await f.open(); assert.match(a.tab.error, expected); assert.equal(a.tab.status, 'ended');
  f.store.hide('a'); assert.equal(f.store.visible('a'), false); await f.store.close(a.tab.key); assert.equal(f.store.tabs.size, 0); f.store.dispose();
});

test('write failure marks unknown terminal ended; failed close retains its tab and can be retried', async () => {
  let fail = true;
  const f = fixture({ writeTerminal: async () => { throw Object.assign(Error('gone'), { code: 'unknown_terminal' }); }, closeTerminal: async () => { if (fail) throw Error('retry'); } });
  const a = await f.open(); f.store.write(a.tab.key, 'x'); await flush(); assert.equal(a.tab.status, 'ended'); assert.match(a.tab.error, /已经结束/);
  await f.store.close(a.tab.key); assert.equal(f.store.tabs.size, 1); assert.equal(a.tab.closing, false);
  fail = false; await f.store.close(a.tab.key); assert.equal(f.store.tabs.size, 0); f.store.dispose();
  assert.match(terminalError({}), /暂时无法使用/);
});

test('archiving detaches output immediately and cancels queued input/resize without waiting for close', async () => {
  const held = deferred(), f = fixture({ closeTerminal: () => held.promise }), a = await f.open();
  f.store.write(a.tab.key, 'queued'); f.store.resize(a.tab.key, 120, 40);
  f.store.closeWindow('a', error => assert.fail(error));
  f.event({ id: a.tab.id, type: 'data', data: 'after archive' }); await flush();
  assert.equal(a.surface.output, ''); assert.equal(a.tab.surface, null);
  assert.equal(f.store.tabs.size, 0); assert.equal(f.store.windows.size, 0);
  assert.deepEqual(f.calls.write, []); assert.deepEqual(f.calls.resize, []);
  held.resolve(); await flush(); f.store.dispose();
});

test('archiving an unattached or rejected opening terminal never spawns or reports a close failure', async () => {
  const held = deferred(), f = fixture({ openTerminal: () => held.promise }), pending = f.open(), errors = [];
  const unopened = f.store.add('a'); f.store.closeWindow('a', error => errors.push(error));
  await f.store.attach(unopened.key, {}, 80, 24);
  held.reject(Error('spawn failed')); await pending; await flush();
  assert.deepEqual(errors, []); assert.deepEqual(f.calls.close, []); assert.equal(f.store.tabs.size, 0); f.store.dispose();
});

test('nonce scope covers only synchronous terminal construction and restores the exact factory on throw', () => {
  const prototype = { createElement(name) { return { localName: name }; } }, document = Object.create(prototype), original = document.createElement;
  const host = { ownerDocument: document }; let style;
  openWithStyleNonce({ open() { style = document.createElement('style'); assert.equal(document.createElement('div').nonce, undefined); } }, host, 'test-only');
  assert.equal(style.nonce, 'test-only'); assert.equal(document.createElement, original); assert.equal(Object.hasOwn(document, 'createElement'), false); assert.equal(document.createElement('style').nonce, undefined);
  assert.throws(() => openWithStyleNonce({ open() { throw Error('failed'); } }, host, 'test-only'), /failed/); assert.equal(document.createElement, original);
  assert.throws(() => openWithStyleNonce({ open() { assert.fail(); } }, host, ''), /缺少/);
});

test('main keeps crew subscribed to the conversation while terminal hides messages and composer', () => {
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  assert.match(main, /useCrew\(client, active && view === 'conversation' \? selected : null\)/);
  assert.match(main, /const terminalOpen = view === 'device'.*terminals\.visible\(DEVICE_TERMINAL_OWNER\)/);
  assert.match(main, /<TerminalWorkspace store=\{terminals\} activeWindow=\{active && terminalOpen \? DEVICE_TERMINAL_OWNER : null\}/);
  assert.match(main, /const board = useWindowBoard\(client\.key\('window', selected\), \{ jump, leaveJump, conversationOnly: selectedSideCollected \|\| access\?\.terminal.allowed === false \}\)/);
  assert.match(main, /<ConversationPage Board=\{TerminalBoard\} boardMode=\{board\.mode\}/);
  assert.match(readFileSync(new URL('../src/ConversationPage.jsx', import.meta.url), 'utf8'), /if \(!group && boardMode === 'terminal'\) \{\n\s+return <Board /);
  assert.match(main, /<BoardSwitch mode=\{board\.mode\} onChange=\{board\.choose\} \/>/);
  assert.doesNotMatch(main, /TerminalButton|terminals\.show\(selected/);
  assert.ok(main.indexOf('<BrowserIcon') < main.indexOf('<BoardSwitch')); assert.ok(main.indexOf('<BoardSwitch') < main.indexOf('aria-label="窗口设置"'));
  assert.doesNotMatch(readFileSync(new URL('../src/terminalState.js', import.meta.url), 'utf8'), /console\.|localStorage|sessionStorage/);
});
