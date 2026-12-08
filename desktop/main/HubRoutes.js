const PhoneServe = require('./PhoneServe');

class HubRoutes {
  constructor({ phoneServe, ssh, devices, selection, serve, readHealth, isStopped, logger }) {
    this.phoneServe = phoneServe;
    this.ssh = ssh;
    this.devices = devices;
    this.selection = selection;
    this.serve = serve;
    this.readHealth = readHealth;
    this.isStopped = isStopped;
    this.logger = logger;
  }

  sshRoute(homeId, memberId, message) {
    const ports = this.selection.snapshot().ports[homeId];
    const port = memberId === 'local' ? ports.local : ports.members[memberId];
    return { route: 'ssh', url: `http://127.0.0.1:${port}/`, message };
  }

  async status(deviceId) {
    if (deviceId === 'local') return this.phoneServe.tailnetStatus();
    try {
      const result = await this.ssh(deviceId).tailscale('status', null, null);
      if (result.code !== 0 || result.tooLarge) return null;
      return PhoneServe.parseTailnetStatus(result.stdout);
    } catch { return null; }
  }

  async localExposure() {
    await this.phoneServe.waitForLaunchSync();
    const status = await this.phoneServe.status();
    return {
      available: status.state === 'ready' ? true : ['off', 'stale', 'conflict'].includes(status.state) ? false : null,
      url: status.state === 'ready' ? new URL(status.url).origin + '/' : null,
      changed: false, moved: false,
      message: status.state === 'ready' ? null : '这台电脑的手机访问没有就绪，成员已改走 SSH；开启手机访问后可重新选家',
    };
  }

  async monitor(homeId) {
    const home = this.devices().find(device => device.id === homeId);
    if (home?.state !== 'ready') return { available: null, changed: false, moved: false, message: null };
    if (homeId === 'local') return this.localExposure();
    return this.remoteExposure(homeId, await this.status(homeId));
  }

  async remoteExposure(homeId, home) {
    if (!home?.running || !home.dnsName) return { available: null, changed: false, moved: false, message: null };
    let exposure;
    if (!home.certDomains.length) {
      exposure = { available: false, changed: false, moved: false,
        message: '这个 tailnet 没有开启 HTTPS 证书，成员已改走 SSH；请在 Tailscale 管理页开启 HTTPS 后重新选家' };
    } else {
      exposure = await this.serve.ensure(homeId, this.ssh(homeId).hubRuntime().port);
      if (exposure.available) exposure.url = `https://${home.dnsName}:${exposure.port}/`;
    }
    if (exposure.available === false) this.selection.retireServe(homeId);
    return exposure;
  }

  async confirmTailnet(deviceId) {
    const value = this.selection.snapshot(), record = value.members[deviceId];
    if (record?.route !== 'tailnet' || record.homeDeviceId !== value.homeDeviceId) return;
    const deadline = Date.now() + 30000;
    while (!this.isStopped() && Date.now() < deadline) {
      try {
        const health = await this.readHealth(deviceId, Math.min(5000, deadline - Date.now()));
        const bridge = health?.homeBridge;
        if (['unauthorized', 'token_unreadable'].includes(bridge?.error)) {
          throw Object.assign(new Error('家不再认这把设备钥匙，请重试'), { code: 'home_unreachable' });
        }
        if (bridge?.connected === true && Date.now() <= deadline) return;
      } catch (error) { if (error.code === 'home_unreachable') throw error; }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
    if (this.isStopped()) throw Object.assign(new Error('后台重启未完成'), { code: 'restart_failed' });
    const plan = this.sshRoute(value.homeDeviceId, deviceId, 'Tailscale 连不上家，已改走 SSH');
    this.logger(plan.message);
    await this.selection.rewriteRoute(deviceId, value.homeDeviceId, plan, null);
  }

  async plan(homeId, targets) {
    const members = new Map(targets.filter(id => id !== homeId)
      .map(id => [id, this.sshRoute(homeId, id, null)]));
    const devices = this.devices();
    if (devices.find(device => device.id === homeId)?.state !== 'ready') return { members, message: null };
    const home = await this.status(homeId);
    if (!home?.running || !home.dnsName || !home.tailnet || !home.magicDnsEnabled) return { members, message: null };
    const candidates = [];
    for (const id of members.keys()) {
      if (devices.find(device => device.id === id)?.state !== 'ready') continue;
      const member = await this.status(id);
      if (member?.running && member.magicDnsEnabled && member.tailnet === home.tailnet) candidates.push(id);
    }
    if (!candidates.length) return { members, message: null };
    const exposure = homeId === 'local' ? await this.localExposure() : await this.remoteExposure(homeId, home);
    if (exposure.available) {
      for (const id of candidates) members.set(id, { route: 'tailnet', url: exposure.url, message: null });
    }
    return { members, message: exposure.message };
  }
}

module.exports = HubRoutes;
