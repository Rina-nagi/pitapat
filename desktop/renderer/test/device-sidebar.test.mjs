import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceHarness, nodes, flush } from './device-harness.mjs';

const rows = tree => tree.filter(node => node.props.id === 'x' && node.props.onSelect);

test('one sidebar receives both device-owned portals; selecting B.x activates B without recreating portal targets', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  const targets = ['A', 'B'].map(id => h.nodes(id).find(node => node.type === 'fixture-portal').props.target);
  assert.notEqual(targets[0], targets[1]);
  const sidebar = h.sidebarNodes();
  assert.equal(sidebar.filter(node => node.type === 'aside').length, 1);
  assert.equal(sidebar.filter(node => node.props.className === 'identity').length, 1);
  assert.equal(sidebar.filter(node => node.props.className?.split(' ').includes('tabs')).length, 1);
  assert.equal(sidebar.filter(node => node.type.name === 'ConnectionMenu').length, 1);
  assert.deepEqual(sidebar.filter(node => node.props['data-sidebar-device']).map(node => node.props['data-sidebar-device']), ['A', 'B']);
  assert.deepEqual(rows(sidebar).map(node => node.props.name), ['A window', 'B window']);
  const sectionB = sidebar.find(node => node.props['data-sidebar-device'] === 'B');
  rows(nodes(sectionB))[0].props.onSelect(); h.nodes('B'); await flush();
  assert.equal(h.nodes('A')[0].props.hidden, true);
  assert.equal(h.nodes('B')[0].props.hidden, false);
  assert.equal(h.nodes('B').find(node => node.type.name === 'ConversationHeader').props.name, 'B window');
  assert.equal(h.nodes('B').find(node => node.type.name === 'Composer').props.deviceId, 'B');
  assert.ok(h.requests.some(request => request.id === 'B' && request.route === '/api/agent/x/history'));
  assert.deepEqual(rows(h.sidebarNodes()).filter(node => node.props.selected).map(node => node.props.name), ['B window']);
  for (const [index, id] of ['A', 'B'].entries()) assert.equal(h.nodes(id).find(node => node.type === 'fixture-portal').props.target, targets[index]);
  rows(h.sidebarNodes())[0].props.onSelect(); h.nodes('A'); await flush();
  assert.equal(h.nodes('A')[0].props.hidden, false);
  assert.equal(h.nodes('B')[0].props.hidden, true);
  assert.deepEqual(rows(h.sidebarNodes()).filter(node => node.props.selected).map(node => node.props.name), ['A window']);
});

test('files and device pages return through the first shared header icon button', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  const back = () => h.nodes('A').find(node => node.props['aria-label'] === '返回');
  const checkBack = () => {
    const actions = h.nodes('A').find(node => node.props.className === 'header-actions');
    assert.equal(nodes(actions).find(node => node.type === 'button').props['aria-label'], '返回');
    assert.equal(back().props.className, 'conversation-menu-button');
    assert.ok(h.nodes('A').some(node => node.type?.name === 'Tooltip' && node.props.children?.props['aria-label'] === '返回'));
    assert.equal(back().props.children.props.name, 'back');
  };
  assert.equal(back(), undefined);
  h.nodes('A').find(node => node.props.className === 'dashboard-card' && text(node).includes('查看工位')).props.onClick();
  assert.ok(h.nodes('A').some(node => node.type.name === 'FileBrowser'));
  checkBack(); back().props.onClick();
  assert.ok(h.nodes('A').some(node => node.props.className === 'dashboard-home'));
  h.nodes('A').find(node => node.type.name === 'ConnectionMenu').props.onSelect('A', 'logs'); h.nodes('A');
  assert.ok(h.nodes('A').some(node => node.type.name === 'DevicePage'));
  checkBack(); back().props.onClick(); assert.ok(h.nodes('A').some(node => node.props.className === 'dashboard-home'));
  assert.equal(back(), undefined);
});

test('workspace headings retain fold behavior without an icon while only remote device fold icons remain', async t => {
  const h = await deviceHarness({ localAndRemote: true }); t.after(h.close);
  const heading = () => h.sidebarNodes().find(node => node.props.className === 'workspace-toggle');
  assert.equal(heading().props.children.type, 'span');
  assert.equal(heading().props.children.props.lang, 'en');
  assert.equal(heading().props['aria-expanded'], true);
  heading().props.onClick();
  assert.equal(heading().props['aria-expanded'], false);
  assert.equal(rows(h.sidebarNodes()).length, 1);
  heading().props.onClick();
  assert.equal(heading().props['aria-expanded'], true);
  assert.equal(rows(h.sidebarNodes()).length, 2);
  assert.equal(nodes(section(h, 'A')).some(node => node.props.className === 'sidebar-device-heading'), false);
  assert.equal(h.sidebarNodes().filter(node => node.props.className?.split(' ').includes('sidebar-device-toggle')).length, 1);
  for (const toggle of h.sidebarNodes().filter(node => node.props.className?.split(' ').includes('sidebar-device-toggle'))) {
    assert.equal(toggle.props.children.props.name, 'chevron');
  }
  h.sidebarNodes().find(node => node.props.className?.split(' ').includes('sidebar-add')).props.onClick();
  await h.nodes('A').find(node => node.type.name === 'SidebarCreateDialog').props.onCreateWorkspace({ displayName: '小桌子', workDir: '/fixture/chinese' }); await flush();
  const chinese = h.sidebarNodes().find(node => node.props.className === 'workspace-toggle' && node.props.children.props.children === '小桌子');
  assert.equal(chinese.props.children.props.lang, undefined);
});

const section = (h, id) => h.sidebarNodes().find(node => node.props['data-sidebar-device'] === id);
const tab = (h, name) => h.sidebarNodes().find(node => node.type === 'button' && node.props['aria-pressed'] !== undefined && text(node) === name);
const content = node => nodes(node).find(value => value.props.className === 'sidebar-device-content');
const text = tree => typeof tree === 'string' || typeof tree === 'number' ? String(tree) : Array.isArray(tree) ? tree.map(text).join('') : text(tree?.props?.children || []);

test('local stays first in roster order; device collapse belongs to its App and name opens its own page', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  await h.roster([...h.source.devices()].reverse());
  assert.deepEqual(h.sidebarNodes().filter(node => node.props['data-sidebar-device']).map(node => node.props['data-sidebar-device']), ['A', 'B']);
  nodes(section(h, 'B')).find(node => node.props.className?.split(' ').includes('sidebar-device-toggle')).props.onClick();
  assert.equal(content(section(h, 'B')).props.hidden, true); assert.equal(content(section(h, 'A')).props.hidden, false);
  nodes(section(h, 'B')).find(node => node.props.className?.split(' ').includes('sidebar-device-name')).props.onClick(); h.nodes('B');
  assert.equal(h.nodes('B')[0].props.hidden, false); assert.equal(h.nodes('B').find(node => node.type.name === 'DevicePage').props.client.deviceId, 'B');
  assert.equal(content(section(h, 'B')).props.hidden, true);
  nodes(section(h, 'B')).find(node => node.props.className?.split(' ').includes('sidebar-device-toggle')).props.onClick();
  assert.equal(content(section(h, 'B')).props.hidden, false); assert.equal(rows(nodes(section(h, 'B'))).length, 1);
});

for (const [state, reason, grey] of [['ready', undefined, false], ['connecting', undefined, false], ['offline', 'dropped', true], ['backend_down', 'backend_unhealthy', true], ['disabled', 'user', true]]) test(`sidebar ${state} renders received state directly and retains clickable cached windows`, async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  await h.roster(h.source.devices().map(device => device.id === 'B' ? { ...device, state, reason, enabled: state !== 'disabled' } : device));
  assert.equal(!!section(h, 'B').props['data-disconnected'], grey);
  assert.equal(rows(nodes(section(h, 'B')))[0].props.name, 'B window');
  rows(nodes(section(h, 'B')))[0].props.onSelect(); h.nodes('B'); await flush();
  assert.equal(h.nodes('B')[0].props.hidden, false);
  assert.equal(h.nodes('B').find(node => node.type.name === 'Composer').props.disabled, state !== 'ready');
  const status = nodes(section(h, 'B')).find(node => node.type.name === 'DeviceConnectionStatus');
  assert.equal(!!status, state !== 'ready');
  if (state === 'disabled') { await status.props.onEnable('B'); assert.deepEqual(h.bridgeCalls.at(-1), ['setDeviceEnabled', 'B', true]); }
  else if (state === 'offline' || state === 'backend_down') { await status.props.onRetry('B'); assert.deepEqual(h.bridgeCalls.at(-1), ['retryDevice', 'B']); }
  if (state === 'backend_down') { await h.state('B', 'connecting'); assert.equal(section(h, 'B').props['data-disconnected'], undefined); await h.state('B', 'backend_down'); assert.equal(section(h, 'B').props['data-disconnected'], true); }
});

test('old backend remains ungreyed; never-connected device shows its header and shared status without made-up windows', async t => {
  const h = await deviceHarness({ localAndRemote: true, initialStates: { B: 'offline' } }); t.after(h.close);
  assert.equal(rows(nodes(section(h, 'B'))).length, 0); assert.equal(section(h, 'B').props['data-disconnected'], true);
  assert.ok(nodes(section(h, 'B')).some(node => node.type.name === 'DeviceConnectionStatus'));
  await h.roster(h.source.devices().map(device => device.id === 'A' ? { ...device, missing: ['logs'] } : device));
  assert.equal(section(h, 'A').props['data-disconnected'], undefined);
  assert.deepEqual(nodes(section(h, 'A')).find(node => node.type.name === 'DeviceConnectionStatus').props.device.missing, ['logs']);
});

test('window rename, avatar and archive in B portal use only B endpoints and do not alter A.x', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  const b = () => rows(nodes(section(h, 'B')))[0];
  await b().props.onRename('B renamed'); await flush();
  assert.equal(b().props.name, 'B renamed'); assert.equal(rows(nodes(section(h, 'A')))[0].props.name, 'A window');
  const png = new Blob(['B pixels'], { type: 'image/png' }); await b().props.onSaveAvatar(png); await flush();
  assert.match(b().props.avatar, /^blob:/); assert.doesNotMatch(rows(nodes(section(h, 'A')))[0].props.avatar, /^blob:/);
  await b().props.onArchive(); await flush();
  assert.equal(rows(nodes(section(h, 'B'))).length, 0); assert.equal(rows(nodes(section(h, 'A'))).length, 1);
  const writes = h.requests.filter(request => ['PATCH', 'PUT', 'POST'].includes(request.options.method));
  assert.deepEqual(writes.map(request => [request.id, request.route]), [['B', '/api/agents/x'], ['B', '/api/agents/x/avatar'], ['B', '/api/agents/x/archive']]);
  assert.equal(writes[1].options.body, png);
});

test('each approval inbox and workgroup stays inside its device section; project shows only current-device inbox', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  await h.choose('A'); await h.choose('B');
  h.event('A', { type: 'approval', requestId: 'A-approval', tool: 'write' }); h.event('B', { type: 'approval', requestId: 'B-one', tool: 'write' }); h.event('B', { type: 'approval', requestId: 'B-two', tool: 'write' });
  assert.deepEqual(rows(h.sidebarNodes()).map(node => node.props.approvalCount), [1, 2]);
  assert.equal(nodes(section(h, 'A')).filter(node => node.props['aria-label']?.endsWith('新建窗口')).length, 1);
  assert.equal(nodes(section(h, 'B')).filter(node => node.props['aria-label']?.endsWith('新建窗口')).length, 1);
  tab(h, 'group').props.onClick(); h.nodes('B'); await flush();
  for (const [id, count] of [['A', 1], ['B', 2]]) {
    const part = section(h, id); assert.match(text(part), /工单群/); assert.match(text(part), new RegExp(`等你确认 · ${count}`));
  }
  const aGroup = nodes(section(h, 'A')).find(node => node.type === 'button' && node.props.className?.startsWith('session'));
  aGroup.props.onClick(); h.nodes('A'); await flush(); assert.equal(h.nodes('A')[0].props.hidden, false);
  assert.equal(h.nodes('A').find(node => node.props.onAnswerMeeting).props.deviceId, 'A');
  tab(h, 'project').props.onClick();
  assert.equal(h.sidebarNodes().filter(node => node.props['data-sidebar-device']).length, 0);
  assert.equal(h.sidebarNodes().filter(node => node.type.name === 'ProjectSidebar').length, 1);
  assert.equal(h.sidebarNodes().filter(node => node.props.className === 'approval-inbox').length, 1);
  assert.match(text(h.sidebarNodes()), /等你确认 · 1/); assert.doesNotMatch(text(h.sidebarNodes()), /等你确认 · 2/);
});

test('no-login capability hides remote workspace plus and dashboard Login without changing local', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  await h.roster(h.source.devices().map(device => device.id === 'B' ? { ...device, capabilities: [] } : device));
  assert.equal(nodes(section(h, 'B')).filter(node => node.props['aria-label']?.endsWith('新建窗口')).length, 0);
  assert.equal(h.nodes('B').some(node => node.props.className === 'dashboard-card' && text(node).includes('登录')), false);
  assert.equal(nodes(section(h, 'A')).filter(node => node.props['aria-label']?.endsWith('新建窗口')).length, 1);
});

test('single device has no device heading but keeps its status line; shared tab survives multi to single to multi; plus creates on current device', async t => {
  const h = await deviceHarness({ localAndRemote: true, controlledSelection: false }); t.after(h.close);
  const roster = h.source.devices(); tab(h, 'group').props.onClick(); await h.roster(roster.filter(device => device.id === 'A'));
  assert.deepEqual(h.sidebarNodes().filter(node => node.props['data-sidebar-device']).map(node => node.props['data-sidebar-device']), ['A']); assert.equal(tab(h, 'group').props['aria-pressed'], true);
  assert.equal(nodes(section(h, 'A')).some(node => node.props.className === 'sidebar-device-heading'), false);
  assert.equal(nodes(section(h, 'A')).some(node => node.type.name === 'DeviceConnectionStatus'), false);
  await h.state('A', 'connecting'); assert.equal(nodes(section(h, 'A')).find(node => node.type.name === 'DeviceConnectionStatus').props.showStartingSeconds, true);
  await h.state('A', 'ready'); assert.equal(nodes(section(h, 'A')).some(node => node.type.name === 'DeviceConnectionStatus'), false);
  assert.equal(h.sidebarNodes().filter(node => node.type === 'button' && node.props.className?.startsWith('session')).length, 1);
  await h.roster(roster); assert.equal(tab(h, 'group').props['aria-pressed'], true); assert.equal(h.sidebarNodes().filter(node => node.props['data-sidebar-device']).length, 2);
  tab(h, 'workspace').props.onClick(); rows(nodes(section(h, 'B')))[0].props.onSelect(); h.nodes('B');
  h.sidebarNodes().find(node => node.props.className?.split(' ').includes('sidebar-add')).props.onClick();
  const dialog = h.nodes('B').find(node => node.type.name === 'SidebarCreateDialog'); assert.equal(dialog.props.deviceName, 'B');
  await dialog.props.onCreateWorkspace({ displayName: 'B new desk', workDir: '/B/work' }); await flush();
  assert.deepEqual(h.requests.filter(request => request.options.method === 'POST').map(request => [request.id, request.route]), [['B', '/api/workspaces']]);
  assert.match(text(section(h, 'B')), /B new desk/); assert.doesNotMatch(text(section(h, 'A')), /B new desk/);
});
