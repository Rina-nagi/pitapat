const { contextBridge, ipcRenderer } = require('electron');

function listen(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('mousecrew', {
  styleNonce: typeof process === 'undefined' ? undefined : process.argv.find(value => value.startsWith('--mousecrew-style-nonce='))?.slice('--mousecrew-style-nonce='.length),
  capsule: {
    get: () => ipcRenderer.invoke('call-capsule:get'),
    onState: callback => listen('call-capsule:state', callback),
    onAvatar: callback => listen('call-capsule:avatar', callback),
    press: id => ipcRenderer.send('call-capsule:press', id),
    size: size => ipcRenderer.send('call-capsule:size', size),
    moveBy: step => ipcRenderer.send('call-capsule:move', step),
  },
});
