const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DeviceRegistry = require('./DeviceRegistry');
const SshConnection = require('./SshConnection');
const LinkConnection = require('./LinkConnection');
const findOpenPort = require('./findOpenPort');
const assessBackend = require('./assessBackend');
const localLog = require('./localLog');
const { REQUIRED_CAPABILITIES } = assessBackend;

function deviceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

class DeviceService {
  constructor({
    registry,
    server,
    mainWindow,
    sendEvent,
    restartLocal,
    backendInstaller,
    Connection = SshConnection,
    socketRoot = null,
    platform = process.platform,
  }) {
    if (!(registry instanceof DeviceRegistry) && !registry?.list) {
      throw new TypeError('registry is required');
    }
    if (!server || typeof server.connection !== 'function') throw new TypeError('server is required');
    if (typeof mainWindow !== 'function') throw new TypeError('mainWindow must be a function');
    if (typeof sendEvent !== 'function') throw new TypeError('sendEvent must be a function');
    if (typeof restartLocal !== 'function') throw new TypeError('restartLocal must be a function');
    this.registry = registry;
    this.server = server;
    this.mainWindow = mainWindow;
    this.sendEvent = sendEvent;
    this.restartLocal = restartLocal;
    this.backendInstaller = backendInstaller;
    this.Connection = Connection;
    this.platform = platform;
    this.ownsSocketRoot = !socketRoot;
    this.socketRoot = socketRoot || fs.mkdtempSync(path.join(
      platform === 'win32' ? os.tmpdir() : '/tmp', 'mcx-',
    ));
    fs.mkdirSync(this.socketRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.socketRoot, 0o700);
    this.connections = new Map();
    this.link = null;
    this.linkService = null;
    this.linkRefresh = Promise.resolve();
    this.mutations = new Map();
    this.destroyed = false;
    this.destroyPromise = null;
    this.started = false;
    this.removeStatusListener = null;
    this.start();
  }

  _assertMain(event) {
    const window = this.mainWindow();
    const contents = window?.webContents;
    if (this.destroyed || !window || window.isDestroyed() || !contents || contents.isDestroyed()
        || event?.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw deviceError('forbidden', '只有主窗口可以管理设备');
    }
  }

  _local() {
    const status = this.server.deviceStatus();
    let state;
    let stage = null;
    let reason = null;
    if (status.state === 'ready') state = 'ready';
    else if (status.state === 'starting' || status.state === 'restarting') {
      state = 'connecting';
      stage = 'check';
    } else {
      state = 'backend_down';
      reason = 'backend_unhealthy';
    }
    const capabilities = Array.isArray(status.capabilities) ? [...status.capabilities] : [];
    const assessment = status.version
      ? assessBackend(status)
      : { missing: [], protocol: null, protocolGap: null, unknownCapabilities: [] };
    return {
      id: 'local',
      name: '这台电脑',
      kind: 'local',
      enabled: true,
      state,
      stage,
      reason,
      detail: status.detail ?? null,
      retryAt: null,
      startingSince: status.startingSince ?? null,
      version: typeof status.version === 'string' ? status.version : null,
      capabilities,
      missing: assessment.missing,
      backendProtocol: assessment.protocol,
      protocolGap: assessment.protocolGap,
      unknownCapabilities: assessment.unknownCapabilities,
      homeBridge: this.localHomeBridge ?? null,
    };
  }

  _remote(record) {
    if (record.kind === 'link') {
      if (record.revoked) return { ...record, kind: 'link', role: 'member', state: 'offline',
        stage: null, reason: 'revoked', detail: '已取消关联 · 旧记录', retryAt: null,
        version: null, capabilities: [], missing: [], backendProtocol: null, protocolGap: null, unknownCapabilities: [],
        ...(this.backendInstaller && { install: null }) };
      const status = this.connections.get(record.id)?.device() || {
        state: record.enabled ? 'connecting' : 'disabled', stage: null,
        reason: record.enabled ? null : 'user', detail: record.enabled ? null : '已由用户断开', retryAt: null,
        version: null, capabilities: [], missing: [], backendProtocol: null, protocolGap: null, unknownCapabilities: [],
      };
      return { ...status, ...record, kind: 'link', role: 'member', ...(this.backendInstaller && { install: null }) };
    }
    if (!record.enabled) {
      return {
        ...record,
        kind: 'ssh',
        state: 'disabled',
        stage: null,
        reason: 'user',
        detail: '已由用户断开',
        ...(this.backendInstaller && { install: null }),
        retryAt: null,
        version: null,
        capabilities: [],
        missing: [],
        backendProtocol: null,
        protocolGap: null,
        unknownCapabilities: [],
      };
    }
    const connection = this.connections.get(record.id);
    const status = connection?.device() || {
      state: 'connecting', stage: 'ssh', reason: null, detail: null, retryAt: null,
      version: null, capabilities: [], missing: [],
      backendProtocol: null, protocolGap: null, unknownCapabilities: [],
    };
    return { ...record, kind: 'ssh', ...status,
      ...(this.backendInstaller && { install: this.backendInstaller.state(record.id, status.state) }) };
  }

  _localForDisplay() {
    const local = this._local();
    return { ...local, name: this.registry.localName() ?? local.name };
  }

  _devices(local) {
    const link = this.link?.device();
    if (link) {
      try { link.name = this.registry.linkName(this.link.address) || link.name; }
      catch (error) { link.detail = error.message; }
    }
    return [local, ...this.registry.list().map(record => this._remote(record)),
      ...(link ? [{ ...link, ...(this.backendInstaller && { install: null }) }] : [])];
  }

  _emit() {
    if (!this.destroyed) {
      this.sendEvent(this._devices(this._localForDisplay()));
      void this.hubService?.changed();
    }
  }

  setHubService(hubService) {
    this.hubService = hubService;
    void hubService.changed();
  }

  hubDevices() {
    return this._devices(this._local()).filter(device => device.kind !== 'link');
  }

  setLinkService(service) {
    this.linkService = service;
    if (this.server.deviceStatus().state === 'ready') void this.refreshLink();
  }

  refreshLink() {
    this.linkRefresh = this.linkRefresh.then(() => this._refreshLink()).catch(() => {
      console.warn('无法刷新关联设备，保留上次状态');
    });
    return this.linkRefresh;
  }

  async _refreshLink() {
    if (this.destroyed || !this.linkService) return;
    let status;
    try { status = await this.linkService.request('GET', '/api/device-link'); }
    catch (error) {
      if (error.code !== 'files_changed') return;
      status = { linked: false };
    }
    if (this.destroyed) return;
    if (!status.linked) {
      if (this.link) {
        const previous = this.link;
        this.link = null;
        await previous.stop();
        this._emit();
      }
      return;
    }
    let id = `link-${status.deviceId}`;
    const used = new Set(this.registry.list().map(record => record.id));
    while (used.has(id)) id += '-link';
    if (this.link?.id === id) return;
    let details;
    try { details = await this.linkService.request('GET', '/api/device-link/connection'); }
    catch (error) {
      if (!['files_changed', 'not_linked'].includes(error.code)) return;
      if (this.link) {
        const previous = this.link;
        this.link = null;
        await previous.stop();
        this._emit();
      }
      return;
    }
    if (this.destroyed) return;
    const previous = this.link;
    this.link = null;
    if (previous) await previous.stop();
    if (this.destroyed) return;
    const connection = new LinkConnection({ id, name: details.mainName, address: details.address,
      viewKey: details.viewKey, onChange: () => { if (this.link === connection) this._emit(); } });
    await connection.start();
    if (this.destroyed) { await connection.stop(); return; }
    this.link = connection;
    this._emit();
  }

  _rejectLink(id) {
    if (this.link?.id === id) throw deviceError('link_device', '这台是关联的主设备，要断开请退出连接，其他操作请回那台电脑上做');
    if (this.registry.list().some(record => record.id === id && record.kind === 'link')) {
      throw deviceError('link_device', '这台是已关联设备，要解除请取消关联这台，其他操作请回那台电脑上做');
    }
  }

  hubSsh(id) {
    return this._remoteConnection(id);
  }

  setLocalHomeBridge(homeBridge) {
    this.localHomeBridge = homeBridge;
    this._emit();
  }

  setMemberKeyStore(store) {
    this.memberKeyStore = store;
    for (const record of this.registry.list()) {
      if (record.kind !== 'link' || !record.enabled || record.revoked) continue;
      try { this._connection(record).start().catch(() => {}); }
      catch { console.warn('无法读取已关联设备的钥匙'); }
    }
  }

  async reconcileMemberConnections(records) {
    const ids = new Set(records.map(record => record.id));
    for (const [id, connection] of this.connections) {
      if (!(connection instanceof LinkConnection) || ids.has(id)) continue;
      await connection.stop();
      this.connections.delete(id);
    }
  }

  async updateMember(record, key) {
    const old = this.connections.get(record.id);
    if (old) await old.stop();
    this.connections.delete(record.id);
    if (this.destroyed) return;
    if (record.enabled) {
      const connection = new LinkConnection({ id: record.id, name: record.name, address: record.address,
        viewKey: key, onChange: () => { if (this.connections.get(record.id) === connection) this._emit(); } });
      this.connections.set(record.id, connection);
      await connection.start();
    }
    this._emit();
  }

  async cancelMember(record) {
    if (!record.revoked) this.registry.revokeMember(record.id);
    const connection = this.connections.get(record.id);
    if (record.revoked && !connection) return;
    if (connection) await connection.stop();
    this.connections.delete(record.id);
    this._emit();
  }

  async removeMember(record) {
    const connection = this.connections.get(record.id);
    if (connection) await connection.stop();
    this.connections.delete(record.id);
    this.registry.remove(record.id);
    this._emit();
  }

  _connection(record) {
    const existing = this.connections.get(record.id);
    if (existing) return existing;
    if (record.kind === 'link') {
      const stored = this.memberKeyStore.read()[record.deviceKeyId];
      if (!stored || stored.address !== record.address) throw deviceError('device_offline', '关联钥匙不可用');
      const connection = new LinkConnection({ id: record.id, name: record.name, address: record.address, viewKey: stored.viewKey,
        onChange: () => { if (this.connections.get(record.id) === connection) this._emit(); } });
      this.connections.set(record.id, connection);
      return connection;
    }
    const connection = new this.Connection({
      id: record.id,
      sshTarget: record.sshTarget,
      socketDir: this.socketRoot,
      requiredCapabilities: REQUIRED_CAPABILITIES,
      findOpenPort,
      onChange: () => {
        this._emit();
        this.backendInstaller?.observe(connection, () => this._emit());
      },
    });
    this.connections.set(record.id, connection);
    return connection;
  }

  _mutate(id, operation) {
    const previous = this.mutations.get(id) || Promise.resolve();
    let current;
    current = previous.catch(() => {}).then(operation).finally(() => {
      if (this.mutations.get(id) === current) this.mutations.delete(id);
    });
    this.mutations.set(id, current);
    return current;
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (typeof this.server.onStatus === 'function') {
      this.removeStatusListener = this.server.onStatus(status => {
        this._emit();
        if (status?.state === 'ready' && this.linkService) void this.refreshLink();
      });
    }
    for (const record of this.registry.list()) {
      if (record.enabled && record.kind !== 'link') this._connection(record).start().catch(() => {});
    }
  }

  listDevices(event) {
    this._assertMain(event);
    return this._devices(this._localForDisplay());
  }

  addDevice(event, input) {
    this._assertMain(event);
    const record = this.registry.add(input);
    const connection = this._connection(record);
    this._emit();
    connection.start().catch(() => {});
    return this._remote(record);
  }

  renameDevice(event, id, name) {
    this._assertMain(event);
    if (id === 'local') {
      this.registry.renameLocal(name);
      const display = this._localForDisplay();
      this.sendEvent(this._devices(display));
      return display;
    }
    if (this.link?.id === id) {
      const saved = this.registry.renameMain(this.link.address, name);
      this._emit();
      return { ...this.link.device(), name: saved };
    }
    const record = this.registry.rename(id, name);
    this._emit();
    return this._remote(record);
  }

  async removeDevice(event, id) {
    this._assertMain(event);
    const record = this.registry.list().find(item => item.id === id);
    if (record?.revoked) {
      this.registry.remove(id);
      this._emit();
      return;
    }
    this._rejectLink(id);
    if (id === 'local') this.registry.remove(id);
    return this._mutate(id, async () => {
      const connection = this.connections.get(id);
      if (!connection && !this.registry.list().some(record => record.id === id)) {
        throw deviceError('unknown_device', '找不到这台设备');
      }
      await this.hubService?.beforeRemove(id);
      if (this.backendInstaller) await this.backendInstaller.cancel(id);
      if (connection) await connection.stop();
      if (this.connections.get(id) === connection) this.connections.delete(id);
      this.registry.remove(id);
      this._emit();
    });
  }

  async setDeviceEnabled(event, id, enabled) {
    this._assertMain(event);
    this._rejectLink(id);
    return this._mutate(id, async () => {
      if (!enabled) await this.hubService?.beforeDisconnect(id);
      const record = this.registry.setEnabled(id, enabled);
      if (!record.enabled) {
        const connection = this.connections.get(id);
        if (this.backendInstaller) await this.backendInstaller.cancel(id);
        if (connection) await connection.stop();
        if (this.connections.get(id) === connection) this.connections.delete(id);
        this._emit();
        return this._remote(record);
      }
      const connection = this._connection(record);
      this._emit();
      connection.start().catch(() => {});
      return this._remote(record);
    });
  }

  retryDevice(event, id) {
    this._assertMain(event);
    if (id === 'local') throw deviceError('local_device', '这台电脑不能做这个操作');
    if (this.link?.id === id) return this.link.retry();
    return this._mutate(id, () => {
      const record = this.registry.list().find(item => item.id === id);
      if (!record) throw deviceError('unknown_device', '找不到这台设备');
      if (!record.enabled) throw deviceError('device_offline', '这台设备已断开');
      this._connection(record).retry().catch(() => {});
    });
  }

  connection(event, deviceId) {
    this._assertMain(event);
    return this.deviceConnection(deviceId);
  }

  deviceConnection(deviceId) {
    if (deviceId === undefined || deviceId === null || deviceId === 'local') {
      return this.server.connection();
    }
    if (this.link?.id === deviceId) return this.link.connection();
    if (this.registry.list().some(record => record.id === deviceId && record.kind === 'link')) {
      if (!this.connections.has(deviceId)) throw deviceError('device_offline', '这台设备还没有连接好');
      return this.connections.get(deviceId).connection();
    }
    return this._remoteConnection(deviceId).connection();
  }

  loginSshConnection(event, deviceId) {
    this._assertMain(event);
    return this._remoteConnection(deviceId);
  }

  terminalConnection(event, deviceId, cwd) {
    this._assertMain(event);
    return this._remoteConnection(deviceId).terminal(cwd);
  }

  async restartBackend(event, deviceId) {
    this._assertMain(event);
    if (deviceId === 'local') {
      await this.restartLocal();
      return { ok: true, via: 'menu' };
    }
    return this._remoteConnection(deviceId).restartBackend();
  }

  backendTail(event, deviceId) {
    this._assertMain(event);
    if (deviceId === 'local') {
      let log;
      try {
        log = localLog(this.server.backendLogFile());
      } catch {
        log = { unavailable: 'read_failed' };
      }
      return {
        log,
        service: { state: 'not_installed' },
        startFailure: this.server.deviceStatus().failure ?? null,
      };
    }
    return this._remoteConnection(deviceId).backendTail();
  }

  _remoteConnection(deviceId) {
    this._rejectLink(deviceId);
    const record = this.registry.list().find(item => item.id === deviceId);
    if (!record) throw deviceError('unknown_device', '找不到这台设备');
    if (!record.enabled) throw deviceError('device_offline', '这台设备已断开');
    const connection = this.connections.get(deviceId);
    if (!connection) throw deviceError('device_offline', '这台设备还没有连接好');
    return connection;
  }

  destroy() {
    if (this.destroyPromise) return this.destroyPromise;
    this.destroyed = true;
    this.destroyPromise = this._destroy();
    return this.destroyPromise;
  }

  async _destroy() {
    this.removeStatusListener?.();
    this.removeStatusListener = null;
    if (this.backendInstaller) await this.backendInstaller.close();
    await Promise.allSettled([...this.mutations.values(), this.linkRefresh]);
    if (this.link) await this.link.stop();
    this.link = null;
    await Promise.all([...this.connections.values()].map(connection => connection.stop()));
    this.connections.clear();
    if (this.ownsSocketRoot) fs.rmSync(this.socketRoot, { recursive: true, force: true });
    else {
      for (const name of fs.readdirSync(this.socketRoot)) {
        fs.rmSync(path.join(this.socketRoot, name), { force: true });
      }
    }
  }
}

module.exports = DeviceService;
