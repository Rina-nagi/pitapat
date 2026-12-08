const NOT_FOUND = [
  'ERR_NAME_NOT_RESOLVED', 'ERR_NAME_RESOLUTION_FAILED', 'ERR_DNS_TIMED_OUT',
  'ERR_DNS_MALFORMED_RESPONSE', 'ERR_DNS_SERVER_FAILURE', 'ERR_DNS_CACHE_MISS',
  'ERR_DNS_FORMAT_ERROR', 'ERR_DNS_NOT_IMPLEMENTED', 'ERR_DNS_REFUSED', 'ERR_DNS_OTHER_FAILURE',
  'ERR_DNS_SECURE_RESOLVER_HOSTNAME_RESOLUTION_FAILED', 'ERR_DNS_SEARCH_EMPTY', 'ERR_DNS_SORT_ERROR',
  'ERR_HOST_RESOLVER_QUEUE_TOO_LARGE', 'ERR_ICANN_NAME_COLLISION',
  'ERR_ADDRESS_INVALID', 'ERR_INVALID_URL', 'ERR_DISALLOWED_URL_SCHEME', 'ERR_UNKNOWN_URL_SCHEME',
];
const REFUSED = [
  'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_FAILED',
  'ERR_CONNECTION_ABORTED', 'ERR_ADDRESS_UNREACHABLE', 'ERR_NETWORK_ACCESS_DENIED',
  'ERR_NETWORK_CHANGED', 'ERR_SOCKET_NOT_CONNECTED',
  'ERR_SOCKS_CONNECTION_FAILED', 'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE',
  'ERR_PROXY_CONNECTION_FAILED', 'ERR_PROXY_UNABLE_TO_CONNECT_TO_DESTINATION',
  'ERR_EMPTY_RESPONSE',
];
const OFFLINE = ['ERR_INTERNET_DISCONNECTED'];
const TIMEOUT = ['ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT', 'ERR_TUNNEL_CONNECTION_FAILED'];
const CERT_PREFIX = 'ERR_CERT_';

function browserNavigationError(code) {
  const name = String(code || '');
  if (NOT_FOUND.includes(name)) {
    return { ok: false, error: { code: name, message: '找不到这个网站，看看网址有没有打错。' } };
  }
  if (REFUSED.includes(name)) {
    return { ok: false, error: { code: name, message: '连不上这个网站，过一会儿再试。' } };
  }
  if (OFFLINE.includes(name)) {
    return { ok: false, error: { code: name, message: '这台电脑没连上网，连上以后再试。' } };
  }
  if (TIMEOUT.includes(name) || name === 'TIMEOUT') {
    return { ok: false, error: { code: name, message: '网站太久没回应，过一会儿再试。' } };
  }
  if (name.startsWith(CERT_PREFIX)) {
    return { ok: false, error: { code: name, message: '这个网站的安全证书有问题，为了安全没有打开。' } };
  }
  return { ok: false, error: { code: name || 'UNKNOWN', message: `网页没有打开（错误码 ${name || 'UNKNOWN'}）。` } };
}

function browserIpc(ipcMain, browser) {
  ipcMain.handle('browser:get-state', () => browser.getState());
  ipcMain.handle('browser:show', () => browser.show());
  ipcMain.handle('browser:hide', () => browser.hide());
  ipcMain.handle('browser:set-bounds', (_event, bounds) => browser.setBounds(bounds));
  ipcMain.handle('browser:capture-preview', () => browser.capturePreview());
  const navigation = (action) => async (_event, ...args) => {
    try {
      const state = await action(...args);
      return { ok: true, state };
    } catch (error) {
      return browserNavigationError(error?.code);
    }
  };
  ipcMain.handle('browser:navigate', navigation((url) => browser.navigate(url)));
  ipcMain.handle('browser:back', navigation(() => browser.back()));
  ipcMain.handle('browser:reload', navigation(() => browser.reload()));
  ipcMain.handle('browser:stop', navigation(() => browser.stop()));
}

module.exports = browserIpc;
