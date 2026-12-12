import assert from 'node:assert/strict';
import LoginFlow from '../src/LoginFlow.js';
import { createLoginTransport } from '../src/loginTransport.js';
import { createDeviceSource } from '../src/deviceSource.js';
import { createDeviceClient } from '../src/deviceClient.js';

export const openingWorkspaces = [{ id: 'desk', displayName: '样鼠', windows: ['main'] }, { id: 'other', displayName: '另一个工作区', windows: [] }, { id: 'locked', lockedMouse: '锁定鼠', windows: [] }];
export const openingProjects = [{ id: 'project', name: '样张项目' }];
export const openingRow = (workspace = 'desk') => ({ workspace, mainWindow: 'main', threads: [{ name: '已有主线', project: 'project' }], recentProject: 'project', canOpen: { main: { ok: true }, side: { ok: true } }, sideWindows: [] });
export const openingFlush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
export const openingDeferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
export function openingFixture({ row = openingRow(), workspaceId = 'desk', windowId = '', readOptions, projects = openingProjects, resume, kind = 'local', sides = [] } = {}) {
  const requests = [], completed = [], notices = [], closed = [], resumed = [];
  let listener, deviceListener, revision = 0, last = null;
  const device = { id: 'fixture-device', kind, state: 'ready', enabled: true, capabilities: ['login'] };
  const client = { deviceId: device.id, device: () => device, revision: () => revision, subscribe: callback => { deviceListener = callback; return () => {}; },
    async api(route, options = {}) {
      requests.push({ route, ...options });
      if (route === '/api/window-open-options') return readOptions ? readOptions() : { workspaces: [row, openingRow('other')] };
      if (route === '/api/projects?archived=all' || route === '/api/projects') return projects;
      if (route.startsWith('/api/side-windows?thread=')) {
        const topic = decodeURIComponent(route.slice('/api/side-windows?thread='.length));
        return { sides: sides.filter(item => item.thread === topic).map(item => ({ id: item.id, workspace: item.workspace || 'desk', side: { parentThread: item.thread, collected: item.collected } })) };
      }
      if (route === '/api/login/providers') return { pi: { available: true }, providers: [{ id: 'claude', name: 'Claude', installed: true, authTypes: ['oauth'], loggedIn: true }] };
      if (route === '/api/login') return { loginId: 'fixture-login' };
      if (route === '/api/login/state') return { active: last ? null : { loginId: 'fixture-login', notifications: [], prompts: [] }, last };
      if (options.method === 'DELETE') return { ok: true };
      assert.fail(route);
    },
  };
  const transport = createLoginTransport(client, handlers => { listener = handlers.onEvent; return { close() {} }; });
  const flow = new LoginFlow({ client, transport, workspaces: openingWorkspaces, workspaceId, windowId, windows: { main: { displayName: '样鼠', runner: 'claude', launchReady: true } },
    onCompleted: id => completed.push(id), onWarning: text => notices.push(text), onClosed: () => closed.push(true),
    onResumeSideWindow: async id => { resumed.push(id); return resume ? resume(id) : { ok: true }; },
  });
  return { flow, client, requests, completed, notices, closed, resumed, sides,
    emit(event) { last = { loginId: 'fixture-login', ...event }; listener(last); },
    disconnect() { device.state = 'offline'; revision++; deviceListener(); },
  };
}
export async function openingDeviceFixture(gateRoute) {
  const device = { id: 'fixture-device', kind: 'ssh', name: 'before', state: 'ready', enabled: true, capabilities: ['login'] };
  let emitDevices, changed = false;
  const source = createDeviceSource({
    onDevicesEvent(callback) { emitDevices = callback; return () => {}; },
    onOpenVoiceSettings: () => () => {},
    async listDevices() { return { ok: true, value: [device] }; },
    async connection() { return { ok: true, value: { baseUrl: 'http://127.0.0.1:12345', token: 'synthetic-fixture-token' } }; },
  });
  await source.ready;
  const entered = openingDeferred(), response = openingDeferred(), requests = [];
  const client = createDeviceClient(source, device.id, async url => {
    const target = new URL(url), route = target.pathname + target.search, first = !requests.includes(gateRoute); requests.push(route);
    const project = changed ? 'project' : 'stale-project';
    const body = route === '/api/window-open-options' ? { workspaces: [{ ...openingRow(), recentProject: project }] } : route === '/api/projects?archived=all' ? [{ id: project, name: project }] : assert.fail(route);
    if (route === gateRoute && first) { entered.resolve(); await response.promise; }
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const flow = new LoginFlow({ client, workspaces: openingWorkspaces, workspaceId: 'desk', transport: { subscribe: () => () => {}, providers: async () => ({ providers: [], pi: { available: true } }) } });
  return { flow, client, requests, entered: entered.promise, release: () => response.resolve(),
    rename() { changed = true; emitDevices([{ ...device, name: 'after' }]); },
    dispose() { flow.dispose(); client.dispose(); source.dispose(); },
  };
}
export async function openingLogin(flow) {
  await flow.next();
  flow.chooseConnection('account'); await flow.next();
  flow.chooseAccountProvider('claude'); await flow.next();
  assert.equal(flow.state.step, 3);
  await flow.start();
}
