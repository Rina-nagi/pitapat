const path = require('node:path');
const HubFiles = require('./HubFiles');
const HubSelection = require('./HubSelection');
const HubMove = require('./HubMove');
const HubTunnels = require('./HubTunnels');
const HubRoutes = require('./HubRoutes');
const HubServe = require('./HubServe');
const findOpenPort = require('./findOpenPort');

const MESSAGES = Object.freeze({
  device_offline: '这台设备还没连上', backend_too_old: '这台设备的后台需要更新后才能当家',
  hand_written_config: '这台设备的家配置是手写的，未改动', key_failed: '没能向家取得设备钥匙',
  write_failed: '没能写好家配置，已还原本次改动', restart_failed: '家配置已写好，但后台重启失败',
  not_a_service: '家配置已写好，但那台后台不是可重启的用户服务',
  tunnel_failed: '没能建立 SSH 隧道', home_unreachable: '家不再认这把设备钥匙，请重试',
});

// Same reading as src/lib/home-bridge-config.js. An external home hosts no phone page, so phones keep
// pairing with this computer; unreadable ⇒ null.
function configKind(text) {
  try {
    const config = JSON.parse(text);
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
    return config.kind === undefined ? 'external' : config.kind === 'mousecrew' ? 'mousecrew' : null;
  } catch { return null; }
}

class HubService {
  constructor({ userData, devices, server, phoneServe, sendEvent, logger = message => console.warn(message), fetch: fetchRequest = fetch, privateFiles }) {
    Object.assign(this, { devices, server, sendEvent, logger, fetch: fetchRequest });
    this.files = new HubFiles({ userData, ssh: id => devices.hubSsh(id), privateFiles });
    this.selection = new HubSelection({ file: path.join(userData, 'hub.json'), files: this.files,
      devices: () => devices.hubDevices(), request: (...args) => this.request(...args),
      restart: id => this.restart(id), findOpenPort, logger, privateFiles,
      planRoutes: (homeId, targets) => this.routes.plan(homeId, targets) });
    this.serve = new HubServe({ selection: this.selection, ssh: id => devices.hubSsh(id), findOpenPort, logger });
    this.routes = new HubRoutes({ phoneServe, selection: this.selection, serve: this.serve,
      ssh: id => devices.hubSsh(id), devices: () => devices.hubDevices(),
      readHealth: (id, timeoutMs) => this.health(id, timeoutMs), isStopped: () => this.stopped, logger });
    this.tunnels = new HubTunnels(id => devices.hubSsh(id), () => this.selection.snapshot());
    Object.assign(this, { busy: false, locked: null, states: new Map(), syncing: null, stopped: false, pollTimer: null });
    this.move = new HubMove({ selection: this.selection, devices: () => devices.hubDevices(),
      request: (...args) => this.request(...args), logger, notify: () => this.emit() });
    devices.setHubService(this);
  }

  snapshot() {
    const value = this.selection.snapshot(), homeId = value.homeDeviceId;
    const manualServeMessage = [...this.states.values()].map(state => state.manualServeMessage).filter(Boolean).join('；');
    const devices = homeId === null && !Object.keys(value.members).length && !this.states.size ? [] : this.devices.hubDevices().map(device => {
      const role = device.id === homeId ? 'home' : 'member';
      const record = value.members[device.id];
      const route = role === 'home' ? 'self' : record?.homeDeviceId === homeId && record.route === 'tailnet' ? 'tailnet'
        : homeId !== null && homeId !== 'local' && device.id !== 'local' ? 'relay' : 'direct';
      const state = this.states.get(device.id);
      return { deviceId: device.id, role, route, state: state?.state || (role === 'home' ? 'home' : 'waiting'),
        reason: state?.reason || null,
        archiveMove: this.selection.archiveMoveFor(device.id),
        message: [state?.message || (record?.homeDeviceId === homeId ? record.routeMessage : null),
          device.id === 'local' ? manualServeMessage : null].filter(Boolean).join('；') || null };
    });
    return { homeDeviceId: homeId, locked: this.locked, busy: this.busy, devices };
  }

  emit() {
    if (!this.stopped) this.sendEvent(this.snapshot());
  }

  fail(deviceId, reason, message) {
    this.states.set(deviceId, { state: 'failed', reason, message: message || MESSAGES[reason] });
  }

  failError(deviceId, error, reason) {
    this.fail(deviceId, Object.hasOwn(MESSAGES, error.code) ? error.code : reason);
  }

  async lock() {
    const files = await this.files.read('local');
    const record = this.selection.snapshot().members.local;
    const transaction = this.selection.snapshot().transaction;
    const pending = transaction?.entries.find(entry => entry.deviceId === 'local');
    const matchesPending = pending && ['config', 'key'].every(name => files[name] === pending.before[name] || files[name] === pending.after?.[name]);
    this.locked = files.config !== null && !this.files.owned(files, record) && !matchesPending
      ? { reason: 'hand_written_config', message: '这台电脑已有手写的家配置，中枢设置已锁住', homeKind: configKind(files.config) } : null;
    if (this.locked) {
      try {
        if ((await this.request('local', 'GET', '/api/device-link')).linked) {
          this.locked.message = '已关联到主设备，要换先退出连接';
        }
      } catch {}
    }
    return this.locked;
  }

  async get() {
    await this.lock();
    return this.snapshot();
  }

  error(code, message) {
    return Object.assign(new Error(message), { code });
  }

  async request(deviceId, method, route, body) {
    const connection = deviceId === 'local' ? this.server.connection() : this.devices.hubSsh(deviceId).connection();
    const response = await this.fetch(connection.baseUrl + route, {
      method, headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Object.assign(this.error(response.status === 401 ? 'home_unreachable' : 'key_failed', '家没有完成这次请求'),
      { status: response.status, backendCode: await response.json().then(body => typeof body?.code === 'string' ? body.code : null, () => null) });
    return response.json();
  }

  async health(deviceId, timeoutMs) {
    const connection = deviceId === 'local' ? this.server.connection() : this.devices.hubSsh(deviceId).connection();
    const response = await this.fetch(connection.baseUrl + '/healthz', {
      headers: { Authorization: `Bearer ${connection.token}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw this.error(response.status === 401 ? 'home_unreachable' : 'restart_failed', '读不到这台的家桥状态');
    return response.json();
  }

  async restart(deviceId) {
    if (deviceId === 'local') await this.server.restart();
    else {
      const result = await this.devices.hubSsh(deviceId).restartBackend();
      if (!result.ok) throw this.error(result.reason, MESSAGES[result.reason] || MESSAGES.restart_failed);
    }
    const deadline = Date.now() + 30000;
    while (!this.stopped && Date.now() < deadline) {
      if (this.devices.hubDevices().find(device => device.id === deviceId)?.state === 'ready') {
        await this.routes.confirmTailnet(deviceId);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw this.error('restart_failed', MESSAGES.restart_failed);
  }

  async set(homeId) {
    if (this.busy) throw this.error('busy', '正在切换家，请等这次完成');
    this.busy = true;
    try {
      if (this.syncing) await this.syncing;
      await this.move.stop();
      const devices = this.devices.hubDevices();
      const home = devices.find(device => device.id === homeId);
      if (homeId !== null && !home) throw this.error('unknown_device', '找不到这台设备');
      if (await this.lock()) throw this.error('locked', this.locked.message);
      if (homeId !== null && home.state !== 'ready') throw this.error('device_offline', MESSAGES.device_offline);
      if (homeId !== null && !home.capabilities.includes('device-keys')) throw this.error('backend_too_old', MESSAGES.backend_too_old);
      const targets = [...new Set([...devices.map(device => device.id), ...Object.keys(this.selection.snapshot().members)])];
      for (const [id, state] of this.states) if (state.manualServeMessage) this.states.delete(id);
      await this.tunnels.destroy();
      return await this.apply(homeId, targets);
    } catch (error) { this.busy = false; this.emit(); throw error; }
  }

  async apply(homeId, targets) {
    this.busy = true;
    const previous = new Map(this.states);
    for (const id of targets) this.states.set(id, { state: 'joining', reason: null, message: '正在配置与家的连接' });
    this.emit();
    try {
      const result = await this.selection.configure(homeId, targets);
      this.states = previous;
      if (!result.rolledBack) for (const id of targets) this.states.delete(id);
      if (result.message && !result.errors.has(homeId)) this.states.set(homeId, { state: 'home', reason: null, message: result.message });
      for (const [id, reason] of result.errors) this.fail(id, reason,
        result.rollbackPending ? '切换中断，正在等设备重新连接后完成回退' : undefined);
    } catch {
      this.states = previous;
      for (const id of targets) this.fail(id, 'write_failed', '上次切换还没收拾完，记录已保留，等设备重新连接后继续');
    } finally {
      this.busy = false;
      this.emit();
      await this.changed();
    }
    return this.snapshot();
  }

  async retry() {
    if (this.busy) throw this.error('busy', '正在切换家，请等这次完成');
    this.busy = true;
    try {
      if (this.syncing) await this.syncing;
      if (await this.lock()) throw this.error('locked', this.locked.message);
    } catch (error) { this.busy = false; throw error; }
    const failed = [...this.states].filter(([, value]) => value.state === 'failed').map(([id]) => id);
    const value = this.selection.snapshot();
    const restart = failed.filter(id => value.members[id]?.needsRestart && this.states.get(id).reason !== 'home_unreachable');
    const configure = failed.filter(id => !restart.includes(id));
    try {
      const eligible = restart.filter(id => value.members[id].homeDeviceId === value.homeDeviceId
        && id !== value.homeDeviceId && value.members[id].configFingerprint !== null);
      const planned = value.homeDeviceId !== null && eligible.length ? await this.routes.plan(value.homeDeviceId, eligible) : null;
      if (planned?.message && this.states.get(value.homeDeviceId)?.state !== 'failed') {
        this.states.set(value.homeDeviceId, { state: 'home', reason: null, message: planned.message });
      }
      for (const id of restart) {
        try {
          const plan = planned?.members.get(id), record = value.members[id];
          let rewritten = false;
          if (plan && (record.route === 'tailnet' || plan.route === 'tailnet')) {
            const current = await this.files.read(id);
            if (!this.files.owned(current, record)) throw this.error('hand_written_config', MESSAGES.hand_written_config);
            const config = JSON.parse(current.config);
            if (record.route !== plan.route || config.privateUrl !== plan.url || config.publicUrl !== plan.url) {
              await this.selection.rewriteRoute(id, value.homeDeviceId, plan, null);
              rewritten = true;
            }
          }
          if (!rewritten) await this.selection.restartMember(id);
          this.states.delete(id);
        } catch (error) { this.failError(id, error, 'restart_failed'); }
      }
    } finally { this.busy = false; }
    if (configure.length) return this.apply(value.homeDeviceId, configure);
    await this.changed().then(() => this.move.retry());
    return this.snapshot();
  }

  changed() {
    if (this.stopped || this.busy) return Promise.resolve();
    if (this.syncing) return this.syncing;
    this.syncing = this.sync().catch(() => {
      this.logger('中枢连接尚未恢复，将在设备状态变化后再试');
    }).finally(() => {
      this.syncing = null;
      this.emit();
      if (!this.locked) void this.move.run();
    });
    return this.syncing;
  }

  async checkExposure(devices) {
    const value = this.selection.snapshot(), homeId = value.homeDeviceId;
    if (homeId === null) return false;
    const members = Object.entries(value.members).filter(([, record]) => record.homeDeviceId === homeId && record.route === 'tailnet');
    const ready = members.filter(([id]) => devices.find(device => device.id === id)?.state === 'ready'
      && this.states.get(id)?.state !== 'failed');
    if (!value.ports[homeId]?.serve && !ready.length) return false;
    const exposure = await this.routes.monitor(homeId);
    if (exposure.available === null) return false;
    if (this.states.get(homeId)?.state !== 'failed') {
      this.states.set(homeId, { state: 'home', reason: null, message: exposure.message });
    }
    const changed = [];
    for (const [id, record] of ready) {
      try {
        if (exposure.available === false) {
          await this.selection.rewriteRoute(id, homeId, this.routes.sshRoute(homeId, id, exposure.message), null);
          continue;
        }
        if (homeId !== 'local') {
          const current = await this.files.read(id);
          if (!this.files.owned(current, record)) throw this.error('hand_written_config', MESSAGES.hand_written_config);
          if (exposure.moved || new URL(JSON.parse(current.config).privateUrl).port !== String(exposure.port)) changed.push(id);
        }
      } catch (error) { this.failError(id, error, 'write_failed'); }
    }
    if (changed.length) {
      const planned = await this.routes.plan(homeId, changed);
      for (const id of changed) {
        try { await this.selection.rewriteRoute(id, homeId, planned.members.get(id), null); }
        catch (error) { this.failError(id, error, 'write_failed'); }
      }
    }
    if (exposure.available === false) await this.serve.cleanup();
    return exposure.changed;
  }

  async sync() {
    if (await this.lock()) return;
    if (this.selection.snapshot().transaction) await this.selection.recover();
    this.selection.retireInactiveServe();
    await this.selection.cleanup();
    await this.serve.cleanup();
    const devices = this.devices.hubDevices();
    for (const [id, record] of Object.entries(this.selection.snapshot().members)) {
      if (!record.needsRestart || this.states.get(id)?.state === 'failed'
          || devices.find(device => device.id === id)?.state !== 'ready') continue;
      try { await this.selection.restartMember(id); this.states.delete(id); }
      catch (error) { this.failError(id, error, 'restart_failed'); }
    }
    const serveChanged = await this.checkExposure(devices);
    const value = this.selection.snapshot(), homeId = value.homeDeviceId;
    this.pollHome(homeId !== null);
    if (homeId === null) {
      for (const id of Object.keys(value.members)) {
        if (this.states.get(id)?.state === 'failed') continue;
        const reason = devices.find(device => device.id === id)?.state === 'ready' ? 'write_failed' : 'device_offline';
        this.fail(id, reason, reason === 'write_failed' ? '上次退出旧家还没完成，请重试' : undefined);
      }
      return;
    }
    const home = devices.find(device => device.id === homeId);
    for (const device of devices.filter(item => item.id !== homeId)) {
      if (this.states.get(device.id)?.state === 'failed') continue;
      const record = value.members[device.id];
      const tailnet = record?.homeDeviceId === homeId && record.route === 'tailnet';
      if ((!tailnet && (home?.state !== 'ready' || device.state !== 'ready')) || (tailnet && device.state === 'disabled')) {
        await this.tunnels.closeDevice(home?.state !== 'ready' && !tailnet ? homeId : device.id);
        this.states.set(device.id, { state: 'waiting', reason: 'device_offline',
          message: tailnet ? '这台设备已断开，连接恢复后再更新状态' : '设备离线，等 SSH 重新连接' });
        continue;
      }
      if (!record || record.homeDeviceId !== homeId) {
        const contents = await this.files.read(device.id);
        if (!this.files.owned(contents, record)) this.fail(device.id, 'hand_written_config');
        else this.fail(device.id, 'key_failed', '这台设备还没加入这个家，请重试');
        continue;
      }
      try {
        const ports = value.ports[homeId];
        let changed = tailnet && serveChanged;
        if (tailnet) await this.tunnels.ensure(homeId, device.id, ports, null);
        else {
          const homePort = homeId === 'local' ? Number(new URL(this.server.connection().baseUrl).port)
            : this.devices.hubSsh(homeId).hubRuntime().port;
          for (let attempt = 0; ; attempt++) {
            try { changed = await this.tunnels.ensure(homeId, device.id, ports, homePort); break; }
            catch (error) {
              if (error.direction !== 'R' || error.code !== 'tunnel_failed') throw error;
              if (attempt >= 2) throw this.error('tunnel_failed', '这台不让在它上面开转发端口（可能 sshd 关了反向转发，也可能口都被占了）');
              Object.assign(ports, await this.selection.rewritePort(device.id, homeId));
            }
          }
        }
        if (changed && device.state === 'ready') await this.request(device.id, 'POST', '/api/home-bridge/retry');
        const bridge = this.devices.hubDevices().find(item => item.id === device.id)?.homeBridge;
        if (['unauthorized', 'token_unreadable'].includes(bridge?.error)) this.fail(device.id, 'home_unreachable');
        else this.states.set(device.id, { state: bridge?.connected ? 'connected' : 'waiting', reason: null,
          message: bridge?.connected ? tailnet && device.state !== 'ready' ? 'SSH 已断开，显示最近一次家桥状态；直连不依赖这条 SSH' : null
            : bridge?.error ? `家桥正在重连：${bridge.error}` : '配置已写好，正在等家桥连上' });
      } catch (error) {
        this.fail(device.id, ['hand_written_config', 'restart_failed', 'not_a_service', 'home_unreachable'].includes(error.code) ? error.code : 'tunnel_failed',
          error.code === 'tunnel_failed' ? error.message : undefined);
      }
    }
  }

  pollHome(enabled) {
    if (!enabled) { clearInterval(this.pollTimer); this.pollTimer = null; return; }
    if (this.pollTimer) return;
    const poll = async () => {
      if (this.stopped || this.busy || this.locked) return;
      void this.move.run();
      const value = this.selection.snapshot();
      if (value.homeDeviceId === 'local' || !value.members.local) return;
      try {
        const response = await this.fetch(`${this.server.connection().baseUrl}/healthz`, { signal: AbortSignal.timeout(5000) });
        this.devices.setLocalHomeBridge((await response.json())?.homeBridge || null);
      } catch { this.devices.setLocalHomeBridge(null); }
    };
    this.pollTimer = setInterval(poll, 5000);
    this.pollTimer.unref?.();
    void poll();
  }

  keepAlive() {
    const state = this.snapshot();
    return state.homeDeviceId === 'local' || state.devices.some(device => device.route === 'relay');
  }

  async beforeRemove(deviceId) {
    if (this.busy) throw this.error('busy', '正在切换家，请等这次完成');
    this.busy = true;
    try {
      if (this.syncing) await this.syncing;
      await this.tunnels.closeDevice(deviceId);
      await this.selection.remove(deviceId);
      this.selection.retireInactiveServe();
      await this.serve.cleanup();
      const remaining = this.selection.forgetServe(deviceId);
      if (remaining.length) {
        const ports = [...new Set(remaining.map(item => item.serve.port))];
        const valid = ports.filter(port => Number.isInteger(port) && port > 0 && port <= 65535);
        const commands = valid.map(port => `tailscale serve --https=${port} off`);
        const name = this.devices.hubDevices().find(device => device.id === deviceId).name.replace(/[\r\n\u2028\u2029]/g, ' ');
        const message = `「${name}」的 Serve 未能确认已关，记录里的口 ${valid.join('、') || '无效'} 可能仍留在那台；`
          + (commands.length ? `请在那台手动关：${commands.join('；')}` : '口子记录不是有效整数，请在那台检查 Serve 配置后手动清理')
          + (valid.length < ports.length && valid.length ? '；另有无效口子记录，需在那台手动核对' : '');
        this.states.set(deviceId, { manualServeMessage: message });
        this.logger(message);
        this.emit();
      }
    } catch { this.logger('删除设备前未能清理它的家配置或钥匙，设备可能已离线'); }
    finally { this.busy = false; }
  }

  beforeDisconnect(deviceId) {
    return this.tunnels.closeDevice(deviceId);
  }

  async destroy() {
    this.stopped = true;
    clearInterval(this.pollTimer);
    if (this.syncing) await this.syncing;
    await this.move.stop();
    await this.tunnels.destroy();
  }
}

module.exports = HubService;
