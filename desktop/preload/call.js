const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, ...args) {
  try { return await ipcRenderer.invoke(channel, ...args); }
  catch { return { ok: false, error: { code: 'ipc_unavailable', message: '暂时拿不到操作结果，请重试。' } }; }
}

function listen(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('mousecrew', {
  styleNonce: typeof process === 'undefined' ? undefined : process.argv.find(value => value.startsWith('--mousecrew-style-nonce='))?.slice('--mousecrew-style-nonce='.length),
  listDevices: () => invoke('call:devices'),
  onDevicesEvent: callback => listen('call:devices-event', callback),
  connection: () => invoke('call:connection'),
  convertAvatarImage: (bytes, maxEdge) => ipcRenderer.invoke('avatar:convert-image', bytes, maxEdge),
  call: {
    info: () => invoke('call:info'),
    report: summary => invoke('call:report', summary),
    reportAvatar: bytes => invoke('call:avatar', bytes),
    onIntent: callback => listen('call:intent', callback),
    minimize: () => invoke('call:minimize'),
    end: () => invoke('call:end'),
    onHangUp: callback => listen('call:hangup', callback),
    pickBackground: extensions => invoke('call:pick-background', extensions),
    openMicrophoneSettings: () => invoke('call:open-microphone-settings'),
    openVoiceSettings: section => invoke('call:open-voice-settings', section),
    microphone: () => invoke('call:microphone'),
  },
});
