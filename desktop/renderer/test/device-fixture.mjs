import { createDeviceSource } from '../src/deviceSource.js';
import { createDeviceClient } from '../src/api.js';

const DEVICE_METHODS = new Set(['connection', 'addDevice', 'renameDevice', 'removeDevice', 'setDeviceEnabled', 'retryDevice', 'restartBackend', 'backendTail']);
const TERMINAL_METHODS = new Set(['openTerminal', 'writeTerminal', 'resizeTerminal', 'closeTerminal']);

function fixtureSource(bridge) {
  const devices = [{ id: 'local', name: '这台电脑', kind: 'local', state: 'ready', enabled: true, capabilities: ['login'] }];
  const boundary = { ...bridge };
  for (const [name, fallback] of [
    ...[...DEVICE_METHODS].map(name => [name, '设备操作失败']),
    ...[...TERMINAL_METHODS].map(name => [name, '终端操作失败']),
  ]) {
    if (typeof bridge[name] !== 'function') continue;
    boundary[name] = async (...args) => {
      try {
        return { ok: true, value: await bridge[name](...args) };
      } catch (error) {
        return {
          ok: false,
          error: {
            code: error?.code || (DEVICE_METHODS.has(name) ? 'device_offline' : 'terminal_error'),
            message: error?.code ? error.message : fallback,
          },
        };
      }
    };
  }
  boundary.listDevices = async () => ({ ok: true, value: devices });
  boundary.onDevicesEvent = listener => { listener(devices); return () => {}; };
  boundary.onOpenVoiceSettings = () => () => {};
  return createDeviceSource(boundary);
}

export const localSourceModule = `
const devices = [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true, capabilities: ['login'] }];
const bridge = { onOpenVoiceSettings: () => () => {}, startLogin() {}, importConversation() {}, navigateBrowser() {} };
export const deviceSource = { devices: () => devices, subscribe: () => () => {}, localBridge: () => bridge };
`;

export function localClient(bridge = {}) {
  const source = fixtureSource(bridge);
  const client = createDeviceClient(source, 'local');
  return { ...client, dispose() { client.dispose(); source.dispose(); } };
}

export function hookClient(context) {
  const source = fixtureSource({ connection: context.connection });
  const client = createDeviceClient(source, 'local', (...args) => context.fetch(...args));
  return { ...client, api: context.api, connection: context.connection, readWindowAvatar: context.readWindowAvatar,
    bridge: context.window?.mousecrew,
    device: () => ({ id: 'local', kind: 'local', state: 'ready' }),
    subscribe(listener) {
      return context.window?.mousecrew?.onServerStatus?.(status => {
        context.invalidateConnection?.();
        listener({ ...status, state: { starting: 'connecting', restarting: 'connecting', error: 'backend_down' }[status.state] || status.state });
      }) || (() => {});
    },
  };
}
