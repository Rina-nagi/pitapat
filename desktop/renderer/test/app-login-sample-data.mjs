import { createDeviceSource } from '@login-source';
import { createDeviceClient as baseClient, bridge as profileBridge, subscribeSSE } from './settings-sample-data.mjs';
export { subscribeSSE };
await profileBridge.setProfileName((await window.mousecrew.getProfile()).name);
export const deviceSource = createDeviceSource(window.mousecrew);
window.loginFixture = { mainReads: [] };
export function createDeviceClient(source, id) {
  const client = baseClient(source, id);
  return { ...client, device: () => source.devices().find(device => device.id === id), bridge: source.localBridge(id),
    api: (route, options) => {
      if (route === '/api/main-agent') { window.loginFixture.mainReads.push(id); return Promise.resolve(id === 'local' ? { workspace: 'other', window: 'architect', problem: null } : { workspace: null, window: null, problem: null }); }
      if (route === '/api/delivery-flow') return Promise.resolve({ default: null, projects: {} });
      if (route === '/api/home-group') return Promise.resolve({ enabled: false, members: [], messages: [] });
      return client.api(route, options);
    },
    readProfile: async () => ({ ...await profileBridge.getProfile(), version: 'fixture-profile', avatarRevision: null }),
    readProfileAvatar: async () => null,
    readGroupNames: async () => ({ app: '本机工单群', home: '主设备群' }),
  };
}
