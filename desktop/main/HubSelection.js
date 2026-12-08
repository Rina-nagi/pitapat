const crypto = require('node:crypto');
const HubStore = require('./HubStore');
const { categories, summary } = require('./HubMoveCategories');

class HubSelection {
  constructor({ file, files, devices, request, restart, findOpenPort, logger, planRoutes, privateFiles }) {
    this.store = new HubStore(file, logger, privateFiles);
    this.files = files;
    this.devices = devices;
    this.request = request;
    this.restart = restart;
    this.findOpenPort = findOpenPort;
    this.logger = logger;
    this.planRoutes = planRoutes;
  }

  snapshot() {
    return structuredClone(this.store.value);
  }

  formerHome(deviceId) {
    const { members, ports } = this.store.value;
    return members[deviceId]?.formerHome ?? (!!ports[deviceId] && ports[deviceId].used !== false);
  }

  moveProgress(deviceId) {
    const progress = this.store.value.archiveMoves?.[deviceId];
    if (progress?.homeDeviceId !== this.store.value.homeDeviceId) return undefined;
    const copy = structuredClone(progress), values = categories(copy);
    return { ...copy, categories: values };
  }

  archiveMoveFor(deviceId) {
    const progress = this.moveProgress(deviceId);
    if (!progress) return null;
    const aggregate = summary(categories(progress));
    return { status: aggregate.status, reason: aggregate.reason ?? null,
      windows: aggregate.status === 'partial' ? aggregate.windows ?? [] : [], at: progress.at ?? null };
  }

  recordMove(deviceId, progress) {
    this.save(value => { value.archiveMoves = { ...value.archiveMoves, [deviceId]: progress }; });
  }

  save(change) {
    const next = this.snapshot();
    change(next);
    this.store.save(next);
  }

  async ports(homeId) {
    if (!this.store.value.ports[homeId]) {
      const local = homeId === 'local' ? null : await this.findOpenPort();
      this.save(value => { value.ports[homeId] = { local, members: {}, used: false }; });
    }
    const members = this.devices().filter(device => device.id !== homeId && device.id !== 'local');
    for (const device of members) {
      if (!this.store.value.ports[homeId].members[device.id]) {
        const port = await this.findOpenPort();
        this.save(value => { value.ports[homeId].members[device.id] = port; });
      }
    }
    return this.snapshot().ports[homeId];
  }

  async revoke(issue) {
    const { devices } = await this.request(issue.homeDeviceId, 'GET', '/api/device-keys');
    const record = devices.find(device => device.issueId === issue.issueId);
    if (record) await this.request(issue.homeDeviceId, 'DELETE', `/api/device-keys/${encodeURIComponent(record.id)}`);
  }

  async cleanup() {
    for (const issue of this.snapshot().cleanup.filter(item => !item.serve)) {
      try {
        await this.revoke(issue);
        this.save(value => { value.cleanup = value.cleanup.filter(item => item.issueId !== issue.issueId); });
      } catch { this.logger('旧家的设备钥匙暂未收回，已记下并会在重新连接后重试'); }
    }
  }

  recordServe(homeId, serve) {
    this.save(value => {
      const previous = value.ports[homeId].serve;
      if (previous && (previous.port !== serve.port || previous.targetPort !== serve.targetPort)) {
        value.cleanup.push({ homeDeviceId: homeId, serve: previous });
      }
      value.ports[homeId].serve = serve;
    });
  }

  retireServe(homeId) {
    const serve = this.snapshot().ports[homeId]?.serve;
    if (!serve) return;
    this.save(value => {
      value.cleanup.push({ homeDeviceId: homeId, serve });
      delete value.ports[homeId].serve;
    });
  }

  retireInactiveServe() {
    const current = this.snapshot();
    const ids = Object.entries(current.ports).filter(([id, ports]) => ports.serve
      && id !== current.homeDeviceId && id !== current.transaction?.homeDeviceId).map(([id]) => id);
    for (const id of ids) this.retireServe(id);
  }

  finishServeCleanup(item) {
    this.save(value => {
      value.cleanup = value.cleanup.filter(entry => !(entry.homeDeviceId === item.homeDeviceId
        && entry.serve?.port === item.serve.port && entry.serve?.targetPort === item.serve.targetPort));
    });
  }

  forgetServe(homeId) {
    const current = this.snapshot();
    const removed = current.cleanup.filter(item => item.homeDeviceId === homeId && item.serve);
    if (current.ports[homeId]?.serve) removed.push({ homeDeviceId: homeId, serve: current.ports[homeId].serve });
    if (!removed.length) return removed;
    this.save(value => {
      delete value.ports[homeId]?.serve;
      value.cleanup = value.cleanup.filter(item => item.homeDeviceId !== homeId || !item.serve);
    });
    return removed;
  }

  async recover() {
    const transaction = this.snapshot().transaction;
    if (!transaction) { await this.cleanup(); return true; }
    for (const entry of transaction.entries) {
      const current = await this.files.read(entry.deviceId);
      const safe = ['config', 'key'].every(name => current[name] === entry.before[name] || current[name] === entry.after?.[name]);
      if (!safe) throw Object.assign(new Error('切换后家配置被手动改过，未覆盖'), { code: 'hand_written_config' });
      await this.files.write(entry.deviceId, entry.before);
    }
    for (const issue of transaction.issues) await this.revoke(issue);
    this.save(value => { value.transaction = null; });
    await this.cleanup();
    return true;
  }

  async configure(homeDeviceId, targets) {
    if (this.store.value.transaction) await this.recover();
    const before = this.snapshot();
    const errors = new Map();
    const devices = this.devices();
    if (homeDeviceId !== null) await this.ports(homeDeviceId);
    let routes = new Map(), message = null;
    const nextMembers = homeDeviceId === before.homeDeviceId ? { ...before.members } : {};
    const transaction = { homeDeviceId, entries: [], issues: [] };
    this.save(value => { value.transaction = transaction; });
    const update = () => this.save(value => { value.transaction = structuredClone(transaction); });
    let failingDevice = homeDeviceId;
    let stage = 'key_failed';
    try {
      const name = homeDeviceId === null ? null : await this.request(homeDeviceId, 'GET', '/api/group-names');
      if (homeDeviceId !== null) {
        stage = 'write_failed';
        const planned = await this.planRoutes(homeDeviceId, targets);
        routes = planned.members; message = planned.message;
      }
      for (const deviceId of targets) {
        failingDevice = deviceId;
        const device = devices.find(item => item.id === deviceId);
        if (device?.state !== 'ready') {
          errors.set(deviceId, 'device_offline');
          if (before.members[deviceId]) nextMembers[deviceId] = before.members[deviceId];
          continue;
        }
        const previous = before.members[deviceId];
        stage = 'write_failed';
        const contents = await this.files.read(deviceId);
        if (!this.files.owned(contents, previous)) {
          errors.set(deviceId, 'hand_written_config');
          if (previous) nextMembers[deviceId] = previous;
          continue;
        }
        if (deviceId === homeDeviceId || homeDeviceId === null) {
          if (!previous) continue;
          const entry = { deviceId, before: contents, after: { config: null, key: null } };
          transaction.entries.push(entry); update();
          await this.files.write(deviceId, entry.after);
          nextMembers[deviceId] = { ...previous, ...this.files.fingerprints(entry.after), needsRestart: true };
          continue;
        }
        const entry = { deviceId, before: contents, after: null };
        transaction.entries.push(entry); update();
        const issueId = crypto.randomUUID();
        transaction.issues.push({ homeDeviceId, issueId }); update();
        stage = 'key_failed';
        const issued = await this.request(homeDeviceId, 'POST', '/api/device-keys', { name: device.name, issueId });
        const plan = routes.get(deviceId), url = plan.url;
        entry.after = {
          key: JSON.stringify({ token: issued.key }) + '\n',
          config: JSON.stringify({ kind: 'mousecrew', privateUrl: url, publicUrl: url,
            tokenFile: 'hub-device-key.json', group: { room: HubSelection.ROOM, name: name?.app || '工单群', members: [] } }) + '\n',
        };
        update();
        stage = 'write_failed';
        await this.files.write(deviceId, entry.after);
        nextMembers[deviceId] = { homeDeviceId, keyId: issued.id, issueId, route: plan.route,
          formerHome: contents.config === null || this.formerHome(deviceId),
          ...(plan.message ? { routeMessage: plan.message } : {}),
          ...this.files.fingerprints(entry.after), needsRestart: true };
      }
    } catch (error) {
      errors.set(failingDevice, stage);
      try { await this.recover(); }
      catch { this.logger('切换中断，回退还没完成；原记录已保留，等设备重新连接后继续'); }
      return { errors, rolledBack: true, rollbackPending: Boolean(this.store.value.transaction) };
    }
    const cleanup = [...this.snapshot().cleanup];
    for (const [deviceId, previous] of Object.entries(before.members)) {
      if (previous.homeDeviceId !== homeDeviceId || previous.issueId !== nextMembers[deviceId]?.issueId) {
        cleanup.push({ homeDeviceId: previous.homeDeviceId, issueId: previous.issueId });
      }
    }
    this.save(value => {
      value.homeDeviceId = homeDeviceId;
      if (homeDeviceId !== null) value.ports[homeDeviceId].used = true;
      value.members = nextMembers;
      value.cleanup = cleanup;
      value.transaction = null;
    });
    this.retireInactiveServe();
    for (const entry of transaction.entries) {
      try { await this.restartMember(entry.deviceId); }
      catch (error) { errors.set(entry.deviceId, ['not_a_service', 'home_unreachable'].includes(error.code) ? error.code : 'restart_failed'); }
    }
    await this.cleanup();
    return { errors, rolledBack: false, message };
  }

  async restartMember(deviceId) {
    await this.restart(deviceId);
    this.save(value => {
      const member = value.members[deviceId];
      if (member.configFingerprint === null && member.keyFingerprint === null) delete value.members[deviceId];
      else member.needsRestart = false;
    });
  }

  async rewritePort(deviceId, homeId) {
    if (this.store.value.members[deviceId].route === 'tailnet') return this.snapshot().ports[homeId];
    const port = await this.findOpenPort();
    return this.rewriteRoute(deviceId, homeId,
      { route: 'ssh', url: `http://127.0.0.1:${port}/`, message: null }, port);
  }

  async rewriteRoute(deviceId, homeId, plan, memberPort) {
    const previous = this.store.value.members[deviceId];
    const current = await this.files.read(deviceId);
    if (!this.files.owned(current, previous)) throw Object.assign(new Error('家配置已被手动改过'), { code: 'hand_written_config' });
    const config = JSON.parse(current.config);
    config.privateUrl = config.publicUrl = plan.url;
    const after = { ...current, config: JSON.stringify(config) + '\n' };
    this.save(value => { value.transaction = { homeDeviceId: homeId, issues: [], entries: [{ deviceId, before: current, after }] }; });
    await this.files.write(deviceId, after);
    this.save(value => {
      if (memberPort !== null) value.ports[homeId].members[deviceId] = memberPort;
      value.members[deviceId] = { ...previous, route: plan.route, ...this.files.fingerprints(after), needsRestart: true };
      delete value.members[deviceId].routeMessage;
      if (plan.message) value.members[deviceId].routeMessage = plan.message;
      value.transaction = null;
    });
    await this.restartMember(deviceId);
    return this.snapshot().ports[homeId];
  }

  async remove(deviceId) {
    if (this.store.value.homeDeviceId === deviceId) {
      return this.configure(null, Object.keys(this.store.value.members));
    }
    const record = this.store.value.members[deviceId];
    if (!record) return;
    try {
      const current = await this.files.read(deviceId);
      if (this.files.owned(current, record)) await this.files.write(deviceId, { config: null, key: null });
    } catch { this.logger('删除设备前未能清理它的家配置，设备可能已离线'); }
    this.save(value => {
      delete value.members[deviceId];
      value.cleanup.push({ homeDeviceId: record.homeDeviceId, issueId: record.issueId });
    });
    await this.cleanup();
  }
}

HubSelection.ROOM = 'group-dev';
module.exports = HubSelection;
