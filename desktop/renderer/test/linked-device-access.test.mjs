import test from 'node:test';
import assert from 'node:assert/strict';
import { mounted, nodes, text, plain, flush } from './board-test-harness.mjs';
import { deviceHarness } from './device-harness.mjs';
import { canLogin, loginAccess, loginReady } from '../src/loginTransport.js';

const capabilities = ['login', 'resident-services', 'logs', 'files', 'agent-shell', 'agent-status-detail', 'agent-restart-wake'];
const workspace = { id: 'desk', displayName: 'Desk', mouseName: 'Mouse', windows: ['a', 'b'] };
const agents = {
  a: { displayName: 'Main', state: 'idle', processAlive: true, process: null },
  b: { displayName: 'Side', state: 'stopped', processAlive: false, process: { reason: 'stopped' } },
};
function client(role, kind = 'link') {
  const calls = [], device = { id: 'linked', kind, name: '公司电脑', role, enabled: true, state: 'ready', capabilities };
  return { calls, deviceId: device.id, device: () => device, revision: () => 0, subscribe: () => () => {},
    health: async () => ({ capabilities }),
    api: async (route, options) => { calls.push({ route, options }); throw Error(`unexpected API ${route}`); },
  };
}
const env = { AbortController, performance };
const child = (tree, name) => nodes(tree).find(node => node.type?.name === name);
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && text(node) === label);

for (const role of ['main', 'member']) {
  test(`${role}: full backend capabilities never turn a linked device into a login/admin connection`, async t => {
    const c = client(role), opened = [];
    assert.equal(canLogin(c.device()), false); assert.equal(loginReady(c.device()), false);
    const h = mounted('DevicePage.jsx', { client: c, agents, workspaces: [workspace], rooms: {}, active: true,
      abort() {}, setNotice() {} }, 'default', env);
    t.after(h.close); h.render(); await flush(); const tree = h.render();
    assert.ok(child(tree, 'DeviceResources')); assert.ok(child(tree, 'DeviceLogs')); assert.ok(child(tree, 'DeviceUsage'));
    assert.equal(child(tree, 'DeviceKeys'), undefined); assert.equal(child(tree, 'ResidentServices'), undefined);
    assert.equal(button(tree, '重启后台'), undefined); assert.equal(button(tree, '终端'), undefined);
    assert.match(text(tree), /终端、登录设置、常驻服务：回那台电脑上做。/);
    assert.equal(child(tree, 'DeviceAgents'), undefined);
    const console = mounted('InspectorConsole.jsx', { client: c, agents, rooms: {}, workspaces: [workspace], sideWindows: [], connected: true, onOpenWindow: id => opened.push(id) }, 'default', env); t.after(console.close);
    console.render(); await flush();
    const cards = nodes(console.render()).filter(node => node.type?.name === 'ConsoleCard');
    for (const card of cards) card.props.onOpenWindow(card.props.card.id);
    assert.deepEqual(opened, ['a', 'b']);
    assert.deepEqual(c.calls, []);
  });

  test(`${role}: workspace mounts no env/docs editor/fallback requests, but retains side-window limit`, async t => {
    const c = client(role);
    const refreshSideWindows = async () => { c.calls.push({ route: '/api/side-windows' }); };
    const h = mounted('WorkspaceSettingsDialog.jsx', { workspace, client: c, windowId: 'a',
      sideWindowWorkspaces: [{ workspace: 'desk', limit: 3, awake: 1 }], refreshSideWindows,
      onSave() {}, onArchive() {}, onClose() {} }); t.after(h.close);
    const tree = h.render();
    assert.equal(child(tree, 'WorkspaceFallback'), undefined); assert.equal(child(tree, 'WindowEnvSettings'), undefined);
    assert.equal(child(tree, 'SettingsTabs').props.sections.some(([key]) => key === 'hooks'), false);
    assert.ok(child(tree, 'WorkspaceSideLimit'));
    for (const name of ['WorkspaceSideLimit', 'WorkspaceDocs']) {
      const component = child(tree, name), nested = mounted(`${name}.jsx`, component.props); t.after(nested.close);
      nested.render(); await flush();
      if (name === 'WorkspaceDocs') {
        assert.match(text(nested.render()), /修改 SYSTEM.md \/ AGENTS.md：回那台电脑上做。/);
        assert.equal(nodes(nested.render()).some(node => node.type === 'button'), false);
      }
    }
    assert.equal(c.calls.filter(({ route }) => /\/main-agent\/brains|\/fallback|\/env|\/docs/.test(route)).length, 0);
    assert.equal(c.calls.filter(({ route }) => route === '/api/side-windows').length, 1);
  });

  test(`${role}: window settings use phone model save and usage without computer-only tools`, async t => {
    const c = client(role), saves = [];
    c.api = async (route, options) => {
      c.calls.push({ route, options });
      assert.equal(route, '/api/login/models?provider=claude');
      return { models: [{ id: 'sonnet', name: 'Sonnet' }] };
    };
    const h = mounted('WindowSettings.jsx', { client: c, windowId: 'a', workspaceId: 'desk', name: 'Main',
      runner: 'claude', transport: 'local', provider: 'claude', model: 'opus', launchReady: true,
      capabilities: { modelSelection: true, wakeItems: true }, isMainWindow: true, permissions: 'ask',
      context: { used: 100, window: 200000 }, compactions: 1,
      onReadKimiCu() { assert.fail('linked settings must not read local tools'); },
      onSave: async value => { saves.push(plain(value)); return value; }, onClose() {} }, 'default', env);
    t.after(h.close); const tree = h.render(); await flush();
    const modelButton = nodes(tree).find(node => node.props['data-choice'] === 'model');
    assert.ok(modelButton); assert.ok(child(tree, 'UsageSummary')); assert.ok(child(tree, 'UsageReadout'));
    assert.equal(child(tree, 'SettingsTabs').props.note, `仅用于这个窗口 · 公司电脑 · ${role === 'main' ? '主设备' : '已关联设备'} · 关联码`); assert.match(text(tree), /修改 SYSTEM.md \/ AGENTS.md：回那台电脑上做。/);
    assert.doesNotMatch(text(tree), /带上本机 MCP|开窗说明书|KimiCU|换脑子|换模型/);
    await modelButton.props.onClick(); await flush();
    await button(h.render(), 'Sonnet').props.onClick();
    assert.deepEqual(saves, [{ model: 'sonnet' }]);
    assert.deepEqual(c.calls.map(call => call.route), ['/api/login/models?provider=claude']);
  });
}

for (const kind of ['local', 'ssh']) test(`${kind}: original login capability remains authoritative`, () => {
  const c = client('main', kind);
  assert.equal(canLogin(c.device()), true); assert.equal(loginReady(c.device()), true);
  assert.equal(canLogin({ ...c.device(), capabilities: [] }), false);
});

for (const [kind, held, reason] of [['local', capabilities, 'allowed'], ['link', capabilities, 'linked_device'], ['link', [], 'linked_device'], ['ssh', [], 'no_login_capability']]) test(`登录门说出不能登的原因：${kind}${held.length ? '' : ' 没有 login 能力'} ⇒ ${reason}`, () => {
  const device = { ...client('main', kind).device(), capabilities: held };
  assert.equal(loginAccess(device), reason); assert.equal(canLogin(device), reason === 'allowed');
});

test('web: a paired phone with the full backend capabilities never reads the login providers it is denied', async t => {
  const c = client('main', 'web');
  assert.equal(canLogin(c.device()), false); assert.equal(loginReady(c.device()), false);
  const h = await deviceHarness(); t.after(h.close);
  h.select('B'); await h.choose('B');
  const start = h.requests.length;
  await h.roster(h.source.devices().map(device => device.id === 'B' ? { ...device, kind: 'web', capabilities } : device));
  assert.equal(h.requests.slice(start).filter(item => item.id === 'B' && item.route === '/api/login/providers').length, 0);
});

test('linked main uses existing choose for private chat and hides terminal entry points', async t => {
  const h = await deviceHarness({ statuses: { B: { quota: { provider: 'claude', remaining: 65 } } } }); t.after(h.close);
  h.select('B'); await h.choose('B');
  const start = h.requests.length;
  await h.roster(h.source.devices().map(device => device.id === 'B' ? { ...device, kind: 'link', capabilities } : device));
  assert.equal(h.nodes('B').some(node => node.type?.name === 'BoardSwitch' || node.type?.name === 'TerminalBoard'), false);
  assert.equal(h.requests.slice(start).filter(item => item.id === 'B' && item.route === '/api/login/providers').length, 0);
  h.nodes('B').find(node => node.type?.name === 'ConnectionMenu').props.onSelect('B'); h.nodes('B');
  h.nodes('B').find(node => node.type?.name === 'Inspector').props.onOpenWindow('x');
  assert.equal(h.nodes('B').some(node => node.type?.name === 'DevicePage'), false);
  assert.ok(h.nodes('B').some(node => node.type?.name === 'Composer'));
  h.nodes('B').find(node => node.props['aria-label'] === '窗口设置').props.onClick();
  const settingsTree = h.nodes('B'), settings = settingsTree.find(node => node.type?.name === 'WindowSettings');
  const usage = settingsTree.find(node => node.type?.name === 'Usage');
  assert.equal(settings.props.quota, usage.props.quota); assert.equal(settings.props.quota.remaining, 65);
  assert.equal(settings.props.speed, usage.props.speed);
  h.select('A'); await h.choose('A');
  assert.ok(h.nodes('A').some(node => node.type?.name === 'BoardSwitch'));
});

for (const role of ['main', 'member']) test(`${role}: link unmounts an already-open phone page, hides its card and makes reset credits read-only`, async t => {
  const h = await deviceHarness(); t.after(h.close); h.select('B');
  const phoneCard = h.nodes('B').find(node => node.props.className === 'dashboard-card' && text(node).startsWith('手机'));
  assert.ok(phoneCard); phoneCard.props.onClick();
  h.nodes('B').find(node => node.type?.name === 'PhonePairingDevices').props.onChoose('B');
  h.nodes('B'); // Apply the DeviceHost navigation effect before reading the next render.
  assert.ok(h.nodes('B').some(node => node.type?.name === 'PhonePage'));
  const start = h.requests.length;
  await h.roster(h.source.devices().map(device => device.id === 'B' ? { ...device, kind: 'link', role, capabilities } : device));
  assert.equal(h.nodes('B').some(node => node.type?.name === 'PhonePage'), false);
  h.nodes('B').find(node => node.props.className?.split(' ').includes('sidebar-home') && node.props['aria-label'] === 'Dashboard').props.onClick();
  assert.equal(h.nodes('B').some(node => node.props.className === 'dashboard-card' && text(node).startsWith('手机')), false);
  await h.choose('B');
  assert.equal(h.nodes('B').find(node => node.type?.name === 'Usage').props.onConsumeResetCredit, null);
  assert.equal(h.requests.slice(start).filter(item => item.id === 'B' && ['/api/phone/phones', '/api/quota/codex/reset-credit'].includes(item.route)).length, 0);
  h.select('A'); await h.choose('A');
  assert.equal(typeof h.nodes('A').find(node => node.type?.name === 'Usage').props.onConsumeResetCredit, 'function');
});

for (const reason of ['unreachable', 'tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
  test(`linked ${reason}: named offline state retries existing device id without cancel wording`, async t => {
    const device = { ...client('main').device(), state: 'offline', reason, detail: '检查两台电脑的 Tailscale。' }, retried = [];
    const h = mounted('DeviceConnectionStatus.jsx', { device, expanded: true, onRetry: async id => retried.push(id) }); t.after(h.close);
    const tree = h.render(); assert.match(text(tree), /公司电脑暂时连不上/); assert.doesNotMatch(text(tree), /取消关联|tailnet_/);
    await button(tree, '重试这台连接').props.onClick(); assert.deepEqual(retried, ['linked']);
    const group = mounted('DeviceSidebarSection.jsx', { device, children: 'Main · Side', onRetry() {}, onHeading() {}, onToggle() {} }); t.after(group.close);
    assert.match(text(group.render()), /上次看到.*Main · Side/);
  });
}

test('retrying a linked device still labels its cached roster as last seen', t => {
  const h = mounted('DeviceSidebarSection.jsx', { device: { ...client('member').device(), state: 'connecting' },
    children: 'Main · Side', onRetry() {}, onHeading() {}, onToggle() {} }); t.after(h.close);
  assert.match(text(h.render()), /上次看到.*Main · Side/);
});

test('explicit revoked linked device has no retry', t => {
  const h = mounted('DeviceConnectionStatus.jsx', { device: { ...client('main').device(), state: 'offline', reason: 'revoked' }, onRetry() { assert.fail('revoked must not retry'); } }); t.after(h.close);
  assert.match(text(h.render()), /已取消这台的关联/);
  assert.equal(button(h.render(), '重试这台连接'), undefined);
});
