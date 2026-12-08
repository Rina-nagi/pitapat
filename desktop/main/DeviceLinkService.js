const tailnetMessage = require('../../kit/core/tailnet/tailnetMessage');
const { OFFER_BUDGET_MS } = require('../../kit/core/tailnet/deviceLinkDeadline');

const MESSAGES = Object.freeze({
  invalid_code: '这段关联码用不了。请在主设备重出一段，复制完整后再贴。这台后台没有重起。',
  invalid_name: '这台设备的名字不合适，请修改后再试。这台后台没有重起。',
  unreachable: '连不上主设备。检查两台的 Tailscale、主设备和 App 是否开着，再试。这台后台没有重起。',
  local_backend_unavailable: '这台的后台没有回话，等它起来再试。这台后台没有重起；如果刚才在关联，请先检查连接状态，不要重复使用关联码。',
  local_unavailable: '无法确认这台设备当前的关联状态。这台后台没有重起。',
  already_configured: '这台已有连接配置，请先退出原来的连接。这台后台没有重起。',
  leave_incomplete: '上次退出连接没做完，请先退出连接。这台后台没有重起。',
  existing_key: '这台上有一份不是这次关联写的钥匙文件，未改动。这台后台没有重起。',
  main_device: '这台已经是主设备，不能直接关联到另一台。这台后台没有重起。',
  own_code: '不能使用这台自己出的关联码。这台后台没有重起。',
  files_changed: '连接配置被改过，未改动文件。这台后台没有重起。',
  write_failed: '没能写好连接配置。这台后台没有重起。',
  delete_failed: '退出连接未完成，请再试一次。这台后台没有重起。',
  busy: '正在进行，请稍候。',
  restart_failed: '连接配置已改变，但这台后台重起失败。',
  not_connected: '这台后台已重起，但没接上主设备。',
  member_cannot_issue: '这台已关联到主设备，已关联设备不能再出码；要让这台当主设备，先退出连接。',
});

const FILE_NAMES = Object.freeze({ key: '设备钥匙文件', record: '关联记录', config: '关联设置' });

class DeviceLinkService {
  constructor({ server, phoneServe, fetch: request = fetch, timeoutMs = 30000, now = Date.now,
    delay = ms => new Promise(resolve => setTimeout(resolve, ms)), onChanged }) {
    this.server = server;
    this.phoneServe = phoneServe;
    this.fetch = request;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.delay = delay;
    this.operation = null;
    this.completedSteps = 0;
    this.onChanged = onChanged;
  }

  setMemberOffer(service) {
    this.memberOffer = service;
  }

  fail(code, file) {
    const name = Object.hasOwn(FILE_NAMES, file) ? FILE_NAMES[file] : null;
    const known = Object.hasOwn(MESSAGES, code) || tailnetMessage(code);
    const category = known ? code : 'unreachable';
    const message = name && category === 'write_failed' ? `没能写好${name}。这台后台没有重起。`
      : name && category === 'delete_failed' ? `没能删除${name}，请再试一次。这台后台没有重起。`
        // 问不到本机 Tailscale 的几种：照实说哪一种，后面接同一句可以做的事。
        : tailnetMessage(category) ? `${tailnetMessage(category)}。检查两台的 Tailscale、主设备和 App 是否开着，再试。这台后台没有重起。`
          : MESSAGES[category];
    return { ok: false, error: { code: category, message } };
  }

  async request(method, route, body) {
    let response, result;
    try {
      const { baseUrl, token } = this.server.connection();
      response = await this.fetch(baseUrl + route, { method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(route === '/api/device-link/join' ? 25000
          : route === '/api/device-link/offer' ? OFFER_BUDGET_MS : 5000) });
      result = await response.json();
    } catch { throw Object.assign(new Error('local backend unavailable'), { code: 'local_backend_unavailable' }); }
    if (!response.ok) throw Object.assign(new Error('request failed'), { code: result?.error, file: result?.file });
    return result;
  }

  async run(operation, action) {
    if (this.operation) return this.fail('busy');
    this.operation = operation;
    this.completedSteps = operation === 'retry' ? 2 : 0;
    try { return await action(); }
    catch (error) { return this.fail(error.code, error.file); }
    finally { this.operation = null; }
  }

  changed() {
    Promise.resolve().then(() => this.onChanged?.()).catch(() => {
      console.warn('无法刷新关联设备，保留上次状态');
    });
  }

  async restart() {
    try { await this.server.restart(); } catch { return false; }
    const deadline = this.now() + this.timeoutMs;
    while (this.now() < deadline) {
      const state = this.server.deviceStatus().state;
      if (state === 'ready') return true;
      if (state === 'error') return false;
      await this.delay(250);
    }
    return false;
  }

  async waitForConnection() {
    const deadline = this.now() + this.timeoutMs;
    while (this.now() < deadline) {
      try {
        if ((await this.request('GET', '/api/home-group')).connected) return true;
      } catch {}
      await this.delay(250);
    }
    return false;
  }

  createCode() {
    return this.run('code', async () => {
      let status;
      try { status = await this.request('GET', '/api/device-link'); }
      catch { return this.fail('local_unavailable'); }
      if (status.address !== null) return this.fail('member_cannot_issue');
      let door = await this.phoneServe.status();
      if (['off', 'stale'].includes(door.state)) door = await this.phoneServe.enable();
      if (door.state !== 'ready' || !door.url) {
        return { ok: false, error: { code: 'door_unavailable',
          message: door.detail || '这台的 Tailscale 门还没打开，请先检查 Tailscale 是否安装、登录并运行。' } };
      }
      const { linkCode, expiresAt } = await this.request('POST', '/api/device-pair/codes', { address: new URL(door.url).origin });
      return { ok: true, value: { linkCode, expiresAt } };
    });
  }

  join(linkCode, name) {
    return this.run('join', async () => {
      let result;
      try { result = await this.request('POST', '/api/device-link/join', { linkCode, name }); }
      catch (error) {
        if (Object.hasOwn(MESSAGES, error.code) || tailnetMessage(error.code)) throw error;
        return this.fail('local_backend_unavailable');
      }
      this.completedSteps = 2;
      if (!await this.restart()) return this.fail('restart_failed');
      this.changed();
      if (!await this.waitForConnection()) return this.fail('not_connected');
      this.completedSteps = 3;
      const memberOffer = await this.memberOffer.join();
      return { ok: true, value: { ...result, memberOffer, message: '已关联到主设备。' } };
    });
  }

  retry() {
    return this.run('retry', async () => {
      try { await this.request('POST', '/api/home-bridge/retry'); } catch {}
      if (!await this.waitForConnection()) return this.fail('not_connected');
      this.completedSteps = 3;
      const memberOffer = await this.memberOffer.join();
      return { ok: true, value: { memberOffer, message: '已关联到主设备。' } };
    });
  }

  leave() {
    return this.run('leave', async () => {
      const result = await this.request('POST', '/api/device-link/leave');
      if (result.needsRestart) {
        if (!await this.restart()) return this.fail('restart_failed');
      }
      this.changed();
      return { ok: true, value: { ...result, message: result.needsRestart ? '已退出连接。' : '这台没有关联。' } };
    });
  }

  async status() {
    if (this.operation) return { ok: true, value: { operation: this.operation,
      ...(['join', 'retry'].includes(this.operation) ? { completedSteps: this.completedSteps } : {}) } };
    try { return { ok: true, value: await this.request('GET', '/api/device-link') }; }
    catch (error) { return this.fail(error.code, error.file); }
  }
}

module.exports = DeviceLinkService;
