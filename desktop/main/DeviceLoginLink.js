const LoginCallbackForward = require('./LoginCallbackForward');

const INSTALL_URL = 'https://docs.anthropic.com/en/docs/claude-code/setup';
const LOCAL = 'local';

function stringList(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function callbackPort(url) {
  const target = new URL(url);
  const callback = target.searchParams.get('redirect_uri') || target.searchParams.get('callback_url');
  if (!callback) return null;
  try {
    const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]+)(?=[/?#]|$)/i.exec(callback);
    if (!match) return null;
    new URL(callback);
    const port = Number(match[2]);
    return port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function linkError(code, message) {
  return Object.assign(new Error(message), { code });
}

class DeviceLoginLink {
  constructor({ devices, shell, fetchImpl = globalThis.fetch, timeoutMs = 5_000 }) {
    if (!devices || typeof devices.listDevices !== 'function'
        || typeof devices.connection !== 'function') {
      throw new TypeError('devices are required');
    }
    if (!shell || typeof shell.openExternal !== 'function') {
      throw new TypeError('shell.openExternal is required');
    }
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be positive');
    this.devices = devices;
    this.shell = shell;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.callbackForward = new LoginCallbackForward({ fetchImpl, timeoutMs });
  }

  _target(url) {
    let target;
    try {
      target = new URL(url);
    } catch {
      throw linkError('invalid_login_link', '登录链接不是有效网址');
    }
    if (typeof url !== 'string' || !['http:', 'https:'].includes(target.protocol)
        || target.username || target.password) {
      throw linkError('invalid_login_link', '登录链接必须是不含用户名和密码的 HTTP(S) 网址');
    }
    return target;
  }

  _connection(event, deviceId) {
    let connection;
    try {
      connection = this.devices.connection(event, deviceId);
    } catch (error) {
      if (['forbidden', 'unknown_device', 'device_offline'].includes(error?.code)) throw error;
      throw linkError('device_offline', '无法连接这台设备');
    }
    if (!connection || typeof connection.baseUrl !== 'string'
        || typeof connection.token !== 'string') {
      throw linkError('device_offline', '无法连接这台设备');
    }
    return connection;
  }

  _listed(event, deviceId) {
    const listed = this.devices.listDevices(event);
    if (typeof deviceId !== 'string' || !deviceId.trim()
        || !Array.isArray(listed) || !listed.some(device => device?.id === deviceId)) {
      throw linkError('unknown_device', '找不到这台设备');
    }
  }

  async _read(connection, path, { what, unsupported }) {
    let response;
    try {
      response = await this.fetch(`${connection.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${connection.token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw linkError('device_offline', '无法连接这台设备');
    }
    if (response.status === 404) throw linkError(...unsupported);
    if (!response.ok) throw linkError('device_offline', `无法读取这台设备的${what}`);
    try {
      return await response.json();
    } catch {
      throw linkError('device_offline', `这台设备返回了无效的${what}`);
    }
  }

  _unchanged(event, deviceId, connection) {
    const current = this._connection(event, deviceId);
    if (current.baseUrl !== connection.baseUrl || current.token !== connection.token) {
      throw linkError('device_offline', '这台设备的连接已经变化');
    }
    const currentDevice = this.devices.listDevices(event).find(device => device?.id === deviceId);
    if (currentDevice?.state !== 'ready') {
      throw linkError('device_offline', '这台设备当前不可用');
    }
  }

  async _openExternal(url) {
    try {
      return await this.shell.openExternal(url);
    } catch {
      throw linkError('open_failed', '没能打开浏览器');
    }
  }

  async open(event, deviceId, url) {
    this._listed(event, deviceId);
    this._target(url);
    if (url === INSTALL_URL) return this.shell.openExternal(url);

    const connection = this._connection(event, deviceId);
    const state = await this._read(connection, '/api/login/state',
      { what: '登录状态', unsupported: ['login_unsupported', '这台设备的后台还不支持登录'] });
    if (!state || typeof state !== 'object' || Array.isArray(state)
        || !Object.hasOwn(state, 'active') || !Object.hasOwn(state, 'last')
        || !stringList(state.links)) {
      throw linkError('device_offline', '这台设备返回了无效的登录状态');
    }
    if (!state.links.includes(url)) {
      throw linkError('unknown_login_link', '这条链接不是该设备当前登录发出的');
    }

    this._unchanged(event, deviceId, connection);
    const port = deviceId === LOCAL ? null : callbackPort(url);
    if (port) {
      if (typeof state.active?.loginId !== 'string') {
        throw linkError('device_offline', '这台设备当前没有登录');
      }
      try {
        const ssh = this.devices.loginSshConnection(event, deviceId);
        await this.callbackForward.open(deviceId, ssh, state.active.loginId, port);
      } catch {
        throw linkError('forward_failed', `无法转发端口 ${port}`);
      }
    }
    return this._openExternal(url);
  }

  async openMcpAuthorization(event, mcpId, url) {
    this._listed(event, LOCAL);
    if (typeof mcpId !== 'string' || !mcpId) throw linkError('unknown_mcp', '找不到这个 MCP');
    this._target(url);
    const connection = this._connection(event, LOCAL);
    const reply = await this._read(connection, `/api/mcp/external/${encodeURIComponent(mcpId)}/authorization`,
      { what: '授权链接', unsupported: ['authorization_unsupported', '这台电脑的后台还不支持 MCP 授权'] });
    if (!stringList(reply?.links)) throw linkError('device_offline', '这台设备返回了无效的授权链接');
    if (!reply.links.includes(url)) {
      throw linkError('unknown_authorization_link', '这条链接不是这个 MCP 当前授权发出的');
    }
    this._unchanged(event, LOCAL, connection);
    return this._openExternal(url);
  }
}

module.exports = DeviceLoginLink;
