const DEVICE_METHODS = new Set([
  'listDevices', 'addDevice', 'renameDevice', 'removeDevice', 'setDeviceEnabled',
  'retryDevice', 'restartBackend', 'backendTail', 'connection',
]);
const TERMINAL_METHODS = new Set([
  'openTerminal', 'writeTerminal', 'resizeTerminal', 'closeTerminal',
]);

function bridgeReply(reply, fallback) {
  if (reply?.ok) return reply.value;
  const error = new Error(reply?.error?.message || fallback);
  if (reply?.error?.code) error.code = reply.error.code;
  throw error;
}

function rendererBridge(bridge) {
  if (!bridge) return bridge;
  const methods = new Map();
  return new Proxy({}, {
    get(_target, name) {
      if (name === 'listTailscalePeers') return undefined;
      const fallback = DEVICE_METHODS.has(name) ? '设备操作失败'
        : TERMINAL_METHODS.has(name) ? '终端操作失败' : null;
      if (!fallback) return Reflect.get(bridge, name, bridge);
      const method = Reflect.get(bridge, name, bridge);
      if (typeof method !== 'function') return method;
      if (!methods.has(name)) {
        methods.set(name, async (...args) => bridgeReply(await method.apply(bridge, args), fallback));
      }
      return methods.get(name);
    },
  });
}

export function createDeviceSource(bridge) {
  const resolvedBridge = rendererBridge(bridge);
  let devices = [], eventRevision = 0, disposed = false, error = null;
  const listeners = new Set(), terminalClosers = new Set();
  const closeTerminals = id => { for (const listener of terminalClosers) listener(id); };
  const notify = () => { for (const listener of listeners) listener(); };
  const receive = values => {
    if (disposed) return;
    const previous = new Map(devices.map(device => [device.id, device]));
    devices = values.map(value => {
      const old = previous.get(value.id);
      return old && JSON.stringify(old) === JSON.stringify(value) ? old : Object.freeze({ ...value });
    });
    error = null;
    notify();
  };
  const unsubscribe = resolvedBridge?.onDevicesEvent?.(values => { eventRevision++; receive(values); });
  const started = eventRevision;
  const ready = Promise.resolve().then(() => {
    if (!resolvedBridge?.listDevices) throw new Error('请在桌面 App 中打开。');
    return resolvedBridge.listDevices();
  }).then(values => { if (started === eventRevision) receive(values); }).catch(value => {
    if (!disposed && started === eventRevision) { error = value.message; notify(); }
  });
  const sharedBridge = Object.freeze(Object.fromEntries(['getProfile', 'setProfileName', 'setProfileAvatar', 'clearProfileAvatar', 'getSidebarProfile', 'setSidebarName', 'setSidebarAvatar', 'clearSidebarAvatar', 'setProfileSync', 'onProfileChanged', 'getAppUpdate', 'checkAppUpdate', 'onAppUpdate', 'focusMainWindow', 'convertAvatarImage', 'getHub', 'setHub', 'retryHub', 'onHubEvent']
    .filter(name => typeof resolvedBridge?.[name] === 'function').map(name => [name, (...args) => resolvedBridge[name](...args)])));
  const requireDevice = id => {
    const device = devices.find(value => value.id === id);
    if (!device) throw new Error('设备已不在清单里');
    return device;
  };
  return Object.freeze({
    ready,
    convertAvatarImage: sharedBridge.convertAvatarImage,
    async listTailscalePeers() {
      try { return bridgeReply(await bridge.listTailscalePeers(), '读不到 Tailscale 里的设备'); }
      catch { return { state: 'error' }; }
    },
    devices: () => devices,
    error: () => error,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    connection(id) { requireDevice(id); return resolvedBridge.connection(id); },
    localBridge(id) {
      const loginLink = typeof resolvedBridge?.openDeviceLoginLink === 'function' ? { openDeviceLoginLink: url => resolvedBridge.openDeviceLoginLink(id, url) } : {};
      if (requireDevice(id).kind === 'local') return resolvedBridge;
      return Object.freeze({ ...sharedBridge, ...loginLink,
        ...Object.fromEntries(['writeTerminal', 'resizeTerminal', 'closeTerminal', 'onTerminalEvent']
          .filter(name => typeof resolvedBridge?.[name] === 'function').map(name => [name, (...args) => resolvedBridge[name](...args)])),
        ...Object.fromEntries(['restartBackend', 'backendTail', 'getPhoneDoor', 'openPhoneDoor', 'installBackend', 'upgradeBackend'].filter(name => typeof resolvedBridge?.[name] === 'function').map(name => [name, () => resolvedBridge[name](id)])),
        ...(typeof resolvedBridge?.onInstallProgress === 'function' ? { onInstallProgress: listener => resolvedBridge.onInstallProgress(event => { if (event.deviceId === id) listener(event); }) } : {}),
        onDeviceTerminalsClosed(listener) { const close = deviceId => { if (deviceId === id) listener(); }; terminalClosers.add(close); return () => terminalClosers.delete(close); },
        ...(typeof resolvedBridge?.styleNonce === 'string' ? { styleNonce: resolvedBridge.styleNonce } : {}),
        ...(typeof resolvedBridge?.openTerminal === 'function' ? { openTerminal: args => resolvedBridge.openTerminal({ ...args, deviceId: id }) } : {}),
      });
    },
    add: value => resolvedBridge.addDevice(value),
    rename: (id, name) => resolvedBridge.renameDevice(id, name),
    async remove(id) { const result = await resolvedBridge.removeDevice(id); closeTerminals(id); return result; },
    async setEnabled(id, enabled) { const result = await resolvedBridge.setDeviceEnabled(id, enabled); if (enabled === false) closeTerminals(id); return result; },
    retry: id => resolvedBridge.retryDevice(id),
    dispose() { disposed = true; unsubscribe?.(); listeners.clear(); terminalClosers.clear(); },
  });
}

export const deviceSource = createDeviceSource(typeof window === 'undefined' ? undefined : window.mousecrew);
