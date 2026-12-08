import { createDeviceSource } from '@hub-source';
import { createDeviceClient as baseClient, bridge as profileBridge, subscribeSSE as baseStream } from './settings-sample-data.mjs';
export const deviceSource = createDeviceSource(window.mousecrew);
const streams = new Set();
let home = { enabled: true, connected: true, name: '家里的群', members: [], roster: [], messages: [] };
window.hubFixture = { setKind(kind) {
  home = { ...home }; delete home.kind;
  if (kind !== undefined) home.kind = kind;
  for (const stream of streams) stream.onEvent({ ...home, type: 'snapshot' });
} };
export function createDeviceClient(source, id) {
  const client = baseClient(source, id), shared = source.localBridge(id);
  return { ...client, device: () => source.devices().find(device => device.id === id),
    api: (route, options) => route === '/api/home-group' ? Promise.resolve(structuredClone(home)) : client.api(route, options),
    bridge: { ...profileBridge, ...Object.fromEntries(['getHub', 'setHub', 'retryHub', 'onHubEvent'].filter(name => typeof shared[name] === 'function').map(name => [name, shared[name]])) },
    readGroupNames: async () => ({ app: '本机工单群', home: '家里的群' }),
  };
}
export function subscribeSSE(options) {
  if (options.route !== '/api/home-group/events') return baseStream(options);
  streams.add(options);
  queueMicrotask(() => { if (streams.has(options)) options.onState('connected'); });
  return { close() { streams.delete(options); } };
}
