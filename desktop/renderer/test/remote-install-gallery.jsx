import { createDeviceSource } from '../src/deviceSource.js';
import { deviceSurfaceData, deviceSurfaceClient } from './device-surface-data.mjs';

export const scene = Number(new URLSearchParams(location.search).get('scene'));
const version = '0.3.0', command = "sudo loginctl enable-linger 'server-user'";
const base = { kind: 'none', version: null, appVersion: version, offer: 'install', reason: null, linger: true, lingerCommand: null, progress: null, result: null };
const success = { ok: true, step: 'cleanup', text: '那台在跑 0.3.0。' };
const cases = {
  2: { kind: 'app', version: '0.2.0', offer: 'upgrade' },
  3: { kind: 'app', version: '0.2.0', offer: 'upgrade' },
  41: { kind: 'app', version: '0.2.0', offer: 'upgrade' },
  42: { kind: 'app', version: '0.2.0', offer: 'upgrade' },
  43: { kind: 'app', version: '0.2.0', offer: 'upgrade' },
  4: { kind: 'app', version, offer: 'install' },
  5: { kind: 'app', version: '0.4.0', offer: 'update_app' },
  6: { kind: 'self', offer: null, reason: '后台是你自己装的，App 不会改动它。' },
  7: { kind: 'unsupported', offer: null, reason: '这台不是 Intel / AMD 的 Linux 设备，App 暂时不能替它装后台。' },
  8: { kind: 'unknown', offer: null, reason: '暂时读不到这台设备的安装状态。' },
  17: { kind: 'app', version, offer: null, result: success },
  18: { kind: 'app', version: '0.2.0', offer: 'upgrade', result: { ok: false, step: 'verify', text: '新版卡在「核对」这一步，没有连上。已经换回 0.2.0，那台的后台在跑。' } },
  19: { kind: 'app', version: '0.2.0', offer: 'upgrade', result: { ok: false, step: 'rollback', text: '新版卡在「起」这一步；换回旧版又卡在「核对」，也没有连上。什么都没删。请在终端里查看那台的后台。' } },
  20: { result: { ok: false, step: 'start', text: '第一次安装卡在「起」这一步，后台没起来。已撤掉这次的后台服务，安装文件还留着。可以再试一次，或在终端里查看。' } },
  22: { kind: 'app', version, offer: null, result: success, linger: false, lingerCommand: command },
  23: { kind: 'app', version, offer: null, result: success, linger: null, lingerCommand: command },
  24: { kind: 'app', version, offer: null, result: success, linger: false, lingerCommand: command },
  28: { kind: 'app', version, offer: null, result: success, linger: false, lingerCommand: command },
  32: { kind: 'unsupported', offer: null, reason: '这台没有当前用户可用的后台服务，App 不能替它装。请先让那台的管理员看看。' },
  35: { kind: 'app', version, offer: null, result: success },
  36: { kind: 'app', version, offer: null, result: success },
  38: { kind: 'app', version: '0.4.0', offer: 'update_app' },
  39: { kind: 'app', version: '0.4.0', offer: 'update_app' },
};
const step = ['inspect', 'fetch', 'send', 'unpack', 'start', 'verify', 'rollback', 'cleanup'][scene - 9];
let devices = [{ id: 'local', kind: 'local', name: '样张电脑', state: 'ready', enabled: true, install: null }, {
  id: 'remote', kind: 'ssh', name: scene === 32 ? '放在远处的那台专门整理资料和运行小助手的服务器'.repeat(3).slice(0, 60) + 'ArchiveServerForLongRunningPersonalProjectsAndResearchMaterialsWithoutSpaces' : '小服务器',
  sshTarget: scene === 32 ? 'ArchiveServerForLongRunningPersonalProjectsAndResearchMaterialsWithoutSpaces' : 'server-user@server.example.invalid', enabled: true,
  state: [2, 3, 5, 6, 17, 18, 22, 23, 24, 28, 35, 36, 38, 39, 41, 42, 43].includes(scene) ? 'ready' : 'backend_down', reason: 'no_backend', missing: [],
  install: { ...base, ...cases[scene], ...(step || [27, 34].includes(scene) ? { progress: { step: step || 'send' } } : {}) },
}];
const remoteDevice = devices[1];
if ([25, 26, 27, 28, 38].includes(scene)) devices = [devices[0]];
const installs = new Set(), terminalEvents = new Set(), calls = [];
let receive, finish, finishRoster;
const activeRoster = { helper: { state: 'busy', displayName: '小助手' }, organizer: { state: 'starting', displayName: '资料整理' }, idle: { state: 'idle', displayName: '闲着的小机' } };
const publish = patch => { devices = devices.map(device => device.id === 'remote' ? { ...device, ...patch } : device); receive(devices); };
const install = action => {
  calls.push([action, 'remote']);
  if (scene === 21) return Promise.resolve({ ok: false, reason: '另一台电脑正在给这台装。等它装完，再试一次。' });
  if (scene !== 40) publish({ install: { ...devices[1].install, progress: { step: 'send' }, result: null } });
  return new Promise(resolve => { finish = result => { publish({ install: { ...devices[1].install, progress: null, result } }); resolve({ ok: result.ok, reason: result.ok ? null : result.text }); }; });
};
const bridge = {
  styleNonce: 'sample-nonce',
  listDevices: async () => ({ ok: true, value: devices }),
  onDevicesEvent(fn) { receive = fn; return () => { receive = null; }; },
  onOpenVoiceSettings: () => () => {},
  installBackend: () => install('install'), upgradeBackend: () => install('upgrade'),
  onInstallProgress(fn) { installs.add(fn); return () => installs.delete(fn); },
  connection: async () => ({ ok: true, value: { baseUrl: 'http://127.0.0.1:41001', token: 'synthetic-only' } }),
  restartBackend: async () => ({ ok: true }), backendTail: async () => ({ ok: true, value: { log: { lines: [] }, service: { state: 'not_installed' } } }),
  getProfile: async () => ({ name: '样张用户' }), getDeviceLink: async () => ({ ok: true, value: { address: null } }),
  addDevice: async () => { if (!devices.some(device => device.id === 'remote')) { devices = [...devices, remoteDevice]; receive(devices); } return { ok: true, value: remoteDevice }; }, retryDevice: async () => ({ ok: true }),
  async openTerminal(options) { calls.push(['terminal', options.deviceId]); const id = 'sample-pty-' + calls.length; queueMicrotask(() => { for (const fn of terminalEvents) fn({ type: 'data', id, data: 'server-user@小服务器:~$ ' }); }); return { ok: true, value: { id } }; },
  async writeTerminal(id, data) { calls.push(['write', id, data]); for (const fn of terminalEvents) fn({ type: 'data', id, data }); return { ok: true }; },
  resizeTerminal: async () => ({ ok: true }), closeTerminal: async () => ({ ok: true }),
  onTerminalEvent(fn) { terminalEvents.add(fn); return () => terminalEvents.delete(fn); },
};
export const deviceSource = createDeviceSource(bridge);
export function createDeviceClient(source, id) {
  let generation = 0;
  const client = deviceSurfaceClient('device-connected', id, devices.find(device => device.id === id), source.localBridge(id));
  const api = client.api;
  return { ...client, device: () => source.devices().find(device => device.id === id), revision: () => generation,
    subscribe(listener) { return source.subscribe(() => { generation++; listener(); }); },
    async api(route, options) {
      if (route === '/api/agents/status') {
        calls.push(['agents-status', id]);
        if (id === 'remote' && scene === 41) return new Promise(resolve => { finishRoster = resolve; });
        if (id === 'remote' && scene === 42) throw Error('合成目标设备名单读取失败');
        return id === 'remote' && scene === 43 ? {} : activeRoster;
      }
      if (route === '/api/workspaces') return { workspaces: [{ id: 'desk', displayName: '样张工位', windows: ['helper'] }] };
      if (route === '/api/device/prerequisites') return { state: 'ok' };
      return api(route, options);
    },
  };
}
export default function useCrew(client) {
  const data = deviceSurfaceData('device-connected');
  if ([25, 26, 27, 28, 38, 41, 42, 43].includes(scene)) data.agents = {};
  else { Object.assign(data.agents.sample, { state: 'busy', displayName: '小助手' }); Object.assign(data.agents.primary, { state: 'starting', displayName: '资料整理' }); }
  data.agentsReady = ![41, 42].includes(scene);
  data.transport = client.device()?.state === 'ready' ? 'ready' : 'disconnected';
  return data;
}
window.installFixture = {
  calls, command, initialStorage: localStorage.length,
  bytes(event) { for (const fn of installs) fn(event); },
  finish(result) { finish(result); },
  finishRoster() { finishRoster(activeRoster); },
  clear() { publish({ install: null, state: 'disabled', enabled: false }); },
};
