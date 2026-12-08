class HubTunnels {
  constructor(ssh, snapshot) {
    this.ssh = ssh;
    this.snapshot = snapshot;
    this.forwards = new Map();
  }

  async open(key, deviceId, direction, listenPort, targetPort, homeId) {
    const connection = this.ssh(deviceId);
    const current = this.forwards.get(key);
    if (current && current.connection === connection && connection.forwardActive(current.handle)
        && current.listenPort === listenPort && current.targetPort === targetPort) return false;
    if (current) await this.close(key);
    const handle = await connection.openForward(direction, listenPort, targetPort);
    this.forwards.set(key, { connection, handle, deviceId, homeId, listenPort, targetPort });
    return true;
  }

  async ensure(homeId, memberId, ports, homePort) {
    const members = this.snapshot().members;
    if (members[memberId]?.homeDeviceId === homeId && members[memberId].route === 'tailnet') {
      await this.close(`member:${memberId}`);
      if (!Object.values(members).some(member => member.homeDeviceId === homeId && member.route !== 'tailnet')) {
        await this.close(`home:${homeId}`);
      }
      return false;
    }
    let changed = false;
    if (homeId !== 'local') {
      changed = await this.open(`home:${homeId}`, homeId, 'L', ports.local, homePort, homeId);
    }
    if (memberId !== 'local') {
      try {
        changed = await this.open(`member:${memberId}`, memberId, 'R', ports.members[memberId],
          homeId === 'local' ? homePort : ports.local, homeId) || changed;
      } catch (error) { throw Object.assign(error, { direction: 'R' }); }
    }
    return changed;
  }

  async close(key) {
    const current = this.forwards.get(key);
    if (!current) return;
    await current.connection.closeForward(current.handle);
    this.forwards.delete(key);
  }

  async closeDevice(deviceId) {
    for (const [key, value] of this.forwards) {
      if (value.deviceId === deviceId || value.homeId === deviceId) await this.close(key);
    }
  }

  async destroy() {
    for (const key of this.forwards.keys()) await this.close(key);
  }
}

module.exports = HubTunnels;
