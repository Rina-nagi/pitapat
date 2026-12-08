import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTerminalStore, DEVICE_TERMINAL_OWNER } from '../src/terminalState.js';
import { providerUsesPoints } from '../../../kit/launch-options.mjs';
import { pointsText } from '../src/login-text.js';

const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
const shell = readFileSync(new URL('../src/OnboardingShell.jsx', import.meta.url), 'utf8');
const terminalCallback = shell.match(/login\.dialog && <LoginDialog[\s\S]*?onOpenTerminal=\{(command => \{[\s\S]*?\})\} skipDevice/)[1];
const terminalPage = main.match(/const openTerminalPage = (command => \{[^\n]*\});/)[1];
const prefillWrite = main.match(/const prefillDeviceTerminal = (command => [^\n]+);/)[1];
const navigationWrite = main.match(/if \(section === 'device-terminal'\) ([^\n]+)/)[1];
const prefillFor = ({ client, store }) => new Function('terminals', 'client', 'DEVICE_TERMINAL_OWNER', `return (${prefillWrite});`)(store, client, DEVICE_TERMINAL_OWNER);
function terminal(deviceId) {
  const calls = [], bridge = { async openTerminal(options) { calls.push(['open', deviceId, options]); return { id: `${deviceId}-pty` }; }, async writeTerminal(id, data) { calls.push(['write', id, data]); }, async closeTerminal() {} };
  const client = { deviceId, device: () => ({ id: deviceId, name: deviceId, kind: deviceId === 'local' ? 'local' : 'ssh', state: 'ready' }) };
  return { client, calls, store: createTerminalStore(bridge, client.device) };
}
for (const targetId of ['local', 'remote']) test(`real main callback and device-navigation receiver prefill only ${targetId}'s own terminal`, async t => {
  const local = terminal('local'), remote = terminal('remote'); t.after(() => { local.store.dispose(); remote.store.dispose(); });
  const dialog = { flow: { sentinel: 'same LoginFlow' }, client: targetId === 'local' ? local.client : remote.client };
  const routed = [], views = [];
  const openTerminalPage = new Function('setView', 'prefillDeviceTerminal', `return (${terminalPage});`)(view => views.push(view), prefillFor(local));
  const callback = new Function('login', 'deviceId', 'onSelectDevice', 'onOpenTerminal', `return (${terminalCallback});`)(
    { dialog }, 'local', (id, section) => routed.push({ id, section }), openTerminalPage);
  const command = "'/fixture/with space/kiro-cli' login"; callback(command);
  if (targetId === 'remote') {
    assert.deepEqual(routed, [{ id: 'remote', section: { name: 'device-terminal', terminalInput: command } }]);
    assert.equal(local.store.tabs.size, 0); assert.deepEqual(views, []);
    new Function('deviceNavigation', 'prefillDeviceTerminal', navigationWrite)(routed[0], prefillFor(remote));
  } else { assert.deepEqual(routed, []); assert.deepEqual(views, ['device']); }
  const target = targetId === 'local' ? local : remote;
  const tab = target.store.tabs.get(target.store.windows.get(DEVICE_TERMINAL_OWNER).selected);
  await target.store.attach(tab.key, { enable() {}, disable() {} }, 80, 24);
  await target.store.attach(tab.key, { enable() {}, disable() {} }, 80, 24);
  assert.deepEqual(target.calls, [['open', targetId, { cols: 80, rows: 24, scope: 'device' }], ['write', `${targetId}-pty`, command]]);
  assert.deepEqual((targetId === 'local' ? remote : local).calls, []); assert.equal(dialog.flow.sentinel, 'same LoginFlow');
});
test('actual pending-result button expression distinguishes Kiro points from ordinary API confirmation', () => {
  const expression = shell.match(/<Button onClick=\{onboardingLogin\.allowApi\}>\{([^\n]+?)\}<\/Button>/)[1];
  const label = new Function('pointsText', `return (providerUsesPoints, onboardingLogin) => (${expression});`)(pointsText);
  assert.equal(label(providerUsesPoints, { pendingResult: { model: { provider: 'kiro' } } }), '允许这个主窗使用 Kiro 账号的点数');
  assert.equal(label(providerUsesPoints, { pendingResult: { model: { provider: 'example' } } }), '允许这个主窗用 API');
});
