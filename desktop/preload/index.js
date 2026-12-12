const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function deviceLinkCall(channel, ...args) {
  try { return await ipcRenderer.invoke(channel, ...args); }
  catch { return { ok: false, error: { code: 'ipc_unavailable', message: '暂时拿不到操作结果，请检查连接状态。' } }; }
}

contextBridge.exposeInMainWorld('mousecrew', {
  styleNonce: typeof process === 'undefined' ? undefined : process.argv.find(value => value.startsWith('--mousecrew-style-nonce='))?.slice('--mousecrew-style-nonce='.length),
  getAppLoginItem: () => ipcRenderer.invoke('app-login-item:get'),
  setAppLoginItem: (enabled) => ipcRenderer.invoke('app-login-item:set', enabled),
  getHub: () => ipcRenderer.invoke('hub:get'),
  setHub: (deviceId) => ipcRenderer.invoke('hub:set', deviceId),
  retryHub: () => ipcRenderer.invoke('hub:retry'),
  createDeviceLinkCode: () => deviceLinkCall('device-link:create-code'),
  cancelMemberDevice: (id) => deviceLinkCall('device-link:cancel-member', id),
  getDeviceLink: () => deviceLinkCall('device-link:status'),
  joinDeviceLink: (code, name) => deviceLinkCall('device-link:join', code, name),
  retryDeviceLink: () => deviceLinkCall('device-link:retry'),
  leaveDeviceLink: () => deviceLinkCall('device-link:leave'),
  onHubEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('hub:event', listener);
    return () => ipcRenderer.removeListener('hub:event', listener);
  },
  listTailscalePeers: () => ipcRenderer.invoke('tailscale:peers'),
  listDevices: () => ipcRenderer.invoke('devices:list'),
  addDevice: (input) => ipcRenderer.invoke('devices:add', input),
  renameDevice: (id, name) => ipcRenderer.invoke('devices:rename', id, name),
  removeDevice: (id) => ipcRenderer.invoke('devices:remove', id),
  setDeviceEnabled: (id, enabled) => ipcRenderer.invoke('devices:set-enabled', id, enabled),
  retryDevice: (id) => ipcRenderer.invoke('devices:retry', id),
  restartBackend: (deviceId) => ipcRenderer.invoke('devices:restart-backend', deviceId),
  backendTail: (deviceId) => ipcRenderer.invoke('devices:backend-tail', deviceId),
  installBackend: (deviceId) => ipcRenderer.invoke('devices:install-backend', deviceId),
  upgradeBackend: (deviceId) => ipcRenderer.invoke('devices:upgrade-backend', deviceId),
  onInstallProgress: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('devices:install-progress', listener);
    return () => ipcRenderer.removeListener('devices:install-progress', listener);
  },
  getPhoneDoor: (deviceId) => ipcRenderer.invoke('phone-door:get', deviceId),
  openPhoneDoor: (deviceId) => ipcRenderer.invoke('phone-door:open', deviceId),
  connection: (deviceId) => ipcRenderer.invoke('connection', deviceId),
  onDevicesEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, devices) => callback(devices);
    ipcRenderer.on('devices:event', listener);
    return () => ipcRenderer.removeListener('devices:event', listener);
  },
  exportConversation: (input) => ipcRenderer.invoke('conversation:export', input),
  pickImportFiles: () => ipcRenderer.invoke('import:pick-files'),
  listWebConversations: (filePaths, cursor = null) => (
    ipcRenderer.invoke('import:list-web', filePaths, cursor)
  ),
  listCliSessions: (source, windowId, cursor = null) => (
    ipcRenderer.invoke('import:list-cli', source, windowId, cursor)
  ),
  planImport: (args) => ipcRenderer.invoke('import:plan', args),
  importConversation: (args) => ipcRenderer.invoke('import:conversation', args),
  cancelImportCompression: () => ipcRenderer.invoke('import:cancel-compression'),
  onImportEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, importEvent) => callback(importEvent);
    ipcRenderer.on('import:event', listener);
    return () => ipcRenderer.removeListener('import:event', listener);
  },
  openDeviceLoginLink: (deviceId, url) => (
    ipcRenderer.invoke('login:open-device-link', deviceId, url)
  ),
  openMcpAuthorization: (mcpId, url) => ipcRenderer.invoke('mcp:open-authorization', mcpId, url),
  focusMainWindow: () => ipcRenderer.invoke('app:focus-main-window'),
  startCall: (input) => deviceLinkCall('call:start', input),
  getCall: () => deviceLinkCall('call:get'),
  showCall: () => deviceLinkCall('call:show'),
  onCallState: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('call:state', listener);
    return () => ipcRenderer.removeListener('call:state', listener);
  },
  onOpenVoiceSettings: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, target) => callback(target);
    ipcRenderer.on('voice-settings:open', listener);
    return () => ipcRenderer.removeListener('voice-settings:open', listener);
  },
  pickLoginDirectory: (defaultPath) => ipcRenderer.invoke('login:pick-directory', defaultPath),
  pickProjectDirectory: () => ipcRenderer.invoke('project:pick-directory'),
  getProjectDropPath: async (file) => {
    try {
      const value = webUtils.getPathForFile(file);
      if (!value) return { ok: false, error: { code: 'path_unavailable', message: '拿不到这个文件夹的路径，请从文件夹添加。' } };
      return { ok: true, value };
    } catch {
      return { ok: false, error: { code: 'path_unavailable', message: '拿不到这个文件夹的路径，请从文件夹添加。' } };
    }
  },
  convertAvatarImage: (bytes, maxEdge) => ipcRenderer.invoke('avatar:convert-image', bytes, maxEdge),
  getProfile: () => ipcRenderer.invoke('profile:get'),
  setProfileName: (name) => ipcRenderer.invoke('profile:set-name', name),
  setProfileAvatar: (pngBytes) => ipcRenderer.invoke('profile:set-avatar', pngBytes),
  clearProfileAvatar: () => ipcRenderer.invoke('profile:clear-avatar'),
  getSidebarProfile: () => ipcRenderer.invoke('profile:get-sidebar'),
  setSidebarName: (name) => ipcRenderer.invoke('profile:set-sidebar-name', name),
  setSidebarAvatar: (pngBytes) => ipcRenderer.invoke('profile:set-sidebar-avatar', pngBytes),
  clearSidebarAvatar: () => ipcRenderer.invoke('profile:clear-sidebar-avatar'),
  setProfileSync: (synced) => ipcRenderer.invoke('profile:set-sync', synced),
  onProfileChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('profile:changed', listener);
    return () => ipcRenderer.removeListener('profile:changed', listener);
  },
  getPhoneServeStatus: () => ipcRenderer.invoke('phone-serve:status'),
  enablePhoneServe: () => ipcRenderer.invoke('phone-serve:enable'),
  installKimiCu: () => ipcRenderer.invoke('kimi-cu:install'),
  getAppUpdate: () => ipcRenderer.invoke('app-update:get'),
  checkAppUpdate: () => ipcRenderer.invoke('app-update:check'),
  onAppUpdate: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('app-update:event', listener);
    return () => ipcRenderer.removeListener('app-update:event', listener);
  },
  getMagpieAvailable: () => ipcRenderer.invoke('devices:magpie-available'),
  getBrowserState: () => ipcRenderer.invoke('browser:get-state'),
  showBrowser: () => ipcRenderer.invoke('browser:show'),
  hideBrowser: () => ipcRenderer.invoke('browser:hide'),
  setBrowserBounds: (bounds) => ipcRenderer.invoke('browser:set-bounds', bounds),
  navigateBrowser: (url) => ipcRenderer.invoke('browser:navigate', url),
  goBackBrowser: () => ipcRenderer.invoke('browser:back'),
  reloadBrowser: () => ipcRenderer.invoke('browser:reload'),
  stopBrowser: () => ipcRenderer.invoke('browser:stop'),
  captureBrowserPreview: () => ipcRenderer.invoke('browser:capture-preview'),
  getBrowserPopoutState: () => ipcRenderer.invoke('browser:popout-state'),
  recallBrowserPopout: () => ipcRenderer.invoke('browser:popout-recall'),
  finishBrowserPopoutReturn: (id) => ipcRenderer.invoke('browser:popout-returned', id),
  focusBrowserPopout: () => ipcRenderer.invoke('browser:popout-focus'),
  onBrowserPopoutState: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('browser:popout-state', listener);
    return () => ipcRenderer.removeListener('browser:popout-state', listener);
  },
  onBrowserPopoutReturn: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('browser:popout-return', listener);
    return () => ipcRenderer.removeListener('browser:popout-return', listener);
  },
  onBrowserState: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('browser:state', listener);
    return () => ipcRenderer.removeListener('browser:state', listener);
  },
  openTerminal: (args) => ipcRenderer.invoke('terminal:open', args),
  writeTerminal: (id, data) => ipcRenderer.invoke('terminal:write', id, data),
  resizeTerminal: (id, cols, rows) => ipcRenderer.invoke('terminal:resize', id, cols, rows),
  closeTerminal: (id) => ipcRenderer.invoke('terminal:close', id),
  onTerminalEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, terminalEvent) => callback(terminalEvent);
    ipcRenderer.on('terminal:event', listener);
    return () => ipcRenderer.removeListener('terminal:event', listener);
  },
});
