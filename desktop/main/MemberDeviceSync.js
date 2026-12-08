class MemberDeviceSync {
  constructor({ server, deviceLink, devices, registry, keys, intervalMs = 30000 }) {
    this.server = server;
    this.deviceLink = deviceLink;
    this.devices = devices;
    this.registry = registry;
    this.keys = keys;
    this.intervalMs = intervalMs;
    this.stopped = false;
    this.running = null;
    this.timer = null;
    this.removeStatusListener = server.onStatus(status => {
      if (status?.state === 'ready') void this.refresh();
    });
    if (server.deviceStatus().state === 'ready') void this.refresh();
  }

  refresh() {
    if (this.stopped || this.running) return this.running;
    const operation = this.run().catch(() => {
      if (!this.stopped) console.warn('无法对账关联设备');
    }).finally(() => this.finished(operation));
    this.running = operation;
    return operation;
  }

  finished(operation) {
    if (this.running !== operation) return;
    this.running = null;
    if (!this.stopped) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { void this.refresh(); }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  cancel(id) {
    const operation = Promise.resolve(this.running).then(async () => {
      if (this.stopped) throw Object.assign(new Error('设备管理正在退出，请稍后再试'), { code: 'busy' });
      let record, keys;
      try {
        record = this.registry.reload().find(item => item.id === id && item.kind === 'link');
        if (record) keys = this.keys.read();
      } catch { throw Object.assign(new Error('读不到这台保存的设备记录或看这台的钥匙，原文件未改动，也没有向后台收回设备钥匙。'), { code: 'storage_unavailable' }); }
      if (!record) throw Object.assign(new Error('找不到这台已关联设备'), { code: 'unknown_device' });
      if (!record.revoked) {
        try { await this.deviceLink.request('DELETE', `/api/device-keys/${encodeURIComponent(record.deviceKeyId)}`); }
        catch (error) {
          if (error.code !== 'device key not found') throw Object.assign(new Error('没能向这台后台收回设备钥匙，请检查后台后再试。原来的记录和看这台的钥匙都没动。'), { code: 'revoke_failed' });
        }
      }
      try {
        delete keys[record.deviceKeyId];
        this.keys.write(keys);
        await this.devices.cancelMember(record);
      } catch {
        throw Object.assign(new Error('设备钥匙已收回，但这台没能清理完旧设置，请再点一次取消关联。'), { code: 'cleanup_failed' });
      }
      return this.registry.list().find(item => item.id === id);
    }).finally(() => this.finished(operation));
    this.running = operation;
    return operation;
  }

  async run() {
    const [offersResult, devicesResult] = await Promise.all([
      this.deviceLink.request('GET', '/api/device-offers'),
      this.deviceLink.request('GET', '/api/device-keys'),
    ]);
    if (this.stopped) return;
    if (!Array.isArray(offersResult.offers) || !Array.isArray(devicesResult.devices)) throw new Error('invalid list');
    const active = new Set(devicesResult.devices.map(device => device.id));
    let keys = this.keys.read();
    const records = this.registry.reload().filter(record => record.kind === 'link');
    await this.devices.reconcileMemberConnections(records);
    if (this.stopped) return;
    const recorded = new Set(records.map(record => record.deviceKeyId));
    const offered = new Set(offersResult.offers.filter(offer => active.has(offer.deviceId)).map(offer => offer.deviceId));
    const orphans = Object.keys(keys).filter(id => !recorded.has(id));
    if (orphans.length) {
      const next = { ...keys };
      for (const id of orphans) delete next[id];
      this.keys.write(next);
      keys = this.keys.read();
    }
    for (const record of records) {
      if (this.stopped) return;
      const stored = keys[record.deviceKeyId];
      if (!record.revoked && active.has(record.deviceKeyId) && ((stored && stored.address === record.address) || offered.has(record.deviceKeyId))) continue;
      if (keys[record.deviceKeyId]) {
        const next = { ...keys };
        delete next[record.deviceKeyId];
        this.keys.write(next);
        keys = this.keys.read();
      }
      if (record.revoked || !active.has(record.deviceKeyId)) await this.devices.cancelMember(record);
      else await this.devices.removeMember(record);
    }
    for (const offer of offersResult.offers) {
      if (this.stopped) return;
      if (!active.has(offer.deviceId) || this.registry.list().some(record => record.kind === 'link' && record.deviceKeyId === offer.deviceId && record.revoked)) {
        await this.deviceLink.request('DELETE', `/api/device-offers/${encodeURIComponent(offer.id)}`);
        continue;
      }
      const current = this.registry.list().find(record => record.kind === 'link' && record.deviceKeyId === offer.deviceId);
      if (keys[offer.deviceId]?.viewKey !== offer.viewKey || keys[offer.deviceId]?.address !== offer.address) {
        this.keys.write({ ...keys, [offer.deviceId]: { address: offer.address, viewKey: offer.viewKey } });
      }
      const name = current?.customName ? current.name : offer.name;
      if (!current || current.name !== name || current.address !== offer.address) {
        this.registry.upsertMember({ deviceKeyId: offer.deviceId, name: offer.name, address: offer.address });
      }
      keys = this.keys.read();
      const record = this.registry.reload().find(item => item.kind === 'link' && item.deviceKeyId === offer.deviceId);
      if (!record || record.name !== name || record.address !== offer.address
          || keys[offer.deviceId]?.viewKey !== offer.viewKey || keys[offer.deviceId]?.address !== offer.address) {
        throw new Error('member readback mismatch');
      }
      await this.devices.updateMember(record, offer.viewKey);
      if (this.stopped) return;
      await this.deviceLink.request('DELETE', `/api/device-offers/${encodeURIComponent(offer.id)}`);
    }
  }

  async destroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.removeStatusListener?.();
    await this.running?.catch(() => {});
  }
}

module.exports = MemberDeviceSync;
