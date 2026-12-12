import { deviceSurfaceData, deviceSurfaceClient, sampleTime } from './device-surface-data.mjs';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';

export const kind = new URLSearchParams(location.search).get('case');
export const mobile = new URLSearchParams(location.search).get('platform') === 'mobile';
export const noop = () => {};
Date.now = () => Date.parse(sampleTime);
export const crew = deviceSurfaceData(kind);
crew.readWorkspaceArchives = async () => ({ archives: [] });
crew.restoreWorkspace = async () => {};
export default function useCrew(client, selected) { return { ...crew, approvalStream: selected }; }
export const bridge = {onOpenVoiceSettings: () => () => {}, 
  navigateBrowser: async () => {}, getBrowserState: async () => ({ url: 'about:blank', title: '' }), onBrowserState: () => noop,
  showBrowser: async () => {}, hideBrowser: async () => {}, setBrowserBounds: async () => {}, goBackBrowser: async () => {}, reloadBrowser: async () => {}, stopBrowser: async () => {},
  getPhoneServeStatus: async () => ({ state: 'ready', url: 'https://synthetic.example.test/m/' }),
  backendTail: async () => ({ log: { lines: ['合成后台停机日志，不是真实故障'] }, service: { state: 'not_installed' }, startFailure: { kind: 'unknown', message: '合成失败原因', at: sampleTime } }),
};
export const devices = [{ id: 'local', kind: 'local', name: '样张电脑', state: kind === 'backend-down' ? 'backend_down' : 'ready', enabled: true, capabilities: ['login'] }];
export const deviceSource = { devices: () => devices, subscribe: () => noop, localBridge: () => bridge, retry: async () => {} };
export function createDeviceClient(source, id = 'local') {
  const client = deviceSurfaceClient(kind === 'phone' ? 'phone-paired' : kind, id, id === 'home' ? { ...devices[0], id, kind: 'web' } : devices[0], bridge);
  const api = client.api, health = client.health;
  client.readGroupNames = async () => ({ app: null, home: null });
  client.api = async (route, options) => {
    if (route === '/api/asks') return { asks: [] };
    if (route === '/api/asks/recipients') return { recipients: [] };
    if (route === '/api/projects') return [];
    if (route === '/api/main-agent') return { workspace: null };
    if (/^\/api\/services\/[^/]+\/restart/.test(route)) return { confirmed: kind === 'services-status' };
    return api(route, options);
  };
  client.health = async () => { const result = await health(); return kind === 'upgrade' ? { ...result, capabilities: [] } : result; };
  return client;
}
export const client = createDeviceClient(deviceSource, mobile ? 'home' : 'local');
export const useHomeGroup = () => ({ enabled: false });
export const createWebDeviceSource = () => { const session = { phase: 'connected', revision: 1 }; return { ...mobileSourceFixture(), devices: () => [{ ...devices[0], id: 'home', kind: 'web' }], session: () => session, subscribe: () => noop, start() {}, retry() {} }; };
export const total = { calls: 2, input: 200, output: 100, cacheRead: 50, cacheWrite: 0, listPriceUsd: .02, withoutListPrice: 0 };
export const calls = { total, nextCursor: null, rows: ['chat', 'group'].map(caller => ({ ...total, caller, agent: 'sample', model: 'sample-model', ts: sampleTime })) };
export const balances = { providers: [
  { providerId: 'sample-provider', name: '样张余额', status: 'found', capturedAt: sampleTime, metrics: [{ id: 'balance', label: '余额', value: 12, unit: 'usd' }] },
  { providerId: 'sample-old', name: '暂时读不到的余额', status: 'unavailable', previous: { capturedAt: sampleTime, metrics: [{ id: 'balance', label: '余额', value: 7, unit: 'usd' }] } },
] };
