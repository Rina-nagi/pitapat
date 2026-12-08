const fs = require('node:fs');
const path = require('node:path');
const PhoneServe = require('./PhoneServe');
const portState = require('./ServePortState');

const result = (state, message, url = null) => ({ state, url, message });
const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535;

class RemotePhoneDoor {
  constructor({ userData, devices, findOpenPort }) {
    this.file = path.join(userData, 'remote-phone-doors.json');
    this.devices = devices;
    this.findOpenPort = findOpenPort;
    this.operations = new Map();
    this.seen = new Map();
  }

  records() {
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid records');
    for (const record of Object.values(value)) {
      if (!record || !validPort(record.port) || !validPort(record.targetPort)
          || (record.pendingTargetPort !== undefined && !validPort(record.pendingTargetPort))) throw new Error('invalid record');
    }
    return value;
  }

  save(records) {
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
  }

  serial(id, action) {
    const previous = this.operations.get(id) || Promise.resolve();
    let operation;
    operation = previous.catch(() => {}).then(action).finally(() => {
      if (this.operations.get(id) === operation) this.operations.delete(id);
    });
    this.operations.set(id, operation);
    return operation;
  }

  async remove(id) {
    return this.serial(id, () => {
      const records = this.records();
      delete records[id];
      this.save(records);
      this.seen.delete(id);
    });
  }

  changed(list) {
    const ids = new Set(list.map(device => device.id));
    for (const id of this.seen.keys()) if (!ids.has(id)) this.seen.delete(id);
    for (const device of list) {
      if (device.kind !== 'ssh' || device.state !== 'ready') {
        this.seen.delete(device.id);
        continue;
      }
      let port;
      try { port = this.devices.hubSsh(device.id).hubRuntime().port; } catch { continue; }
      if (this.seen.get(device.id) === port) continue;
      this.seen.set(device.id, port);
      void this.serial(device.id, async () => {
        try {
          if (this.records()[device.id]) await this.run(device.id, true);
        } catch {}
      });
    }
  }

  get(id) { return this.serial(id, () => this.run(id, false)); }
  open(id) { return this.serial(id, () => this.run(id, true)); }

  async run(id, open) {
    if (id === 'local') return result('error', '本机请使用原有的手机访问设置。');
    let ssh;
    try { ssh = this.devices.hubSsh(id); }
    catch { return result('unreachable', '这台设备的 SSH 没有连接。'); }
    try {
      const statusResult = await ssh.tailscale('status', null, null);
      if (statusResult.code !== 0 || statusResult.tooLarge) {
        if (/not found|command not found/i.test(statusResult.stderr)) return result('no-tailscale', '那台没有安装 Tailscale。');
        return result('error', '读不到那台的 Tailscale 状态。');
      }
      const status = PhoneServe.parseTailnetStatus(statusResult.stdout);
      if (!status) return result('error', '读不到那台的 Tailscale 状态。');
      if (!status.running) return result('no-tailscale', '那台的 Tailscale 没有登录或运行。');
      if (!status.dnsName) return result('error', '读不到那台在 tailnet 里的名字。');
      if (!status.certDomains.length) return result('no-https', '请在 Tailscale 管理页开启 HTTPS 证书。');
      const targetPort = ssh.hubRuntime().port;
      if (!validPort(targetPort)) return result('error', '那台的后台端口还没有准备好。');
      const records = this.records();
      const record = records[id];
      const read = async () => {
        const value = await ssh.tailscale('serve-status', null, null);
        if (value.code !== 0 || value.tooLarge) throw new Error('serve status');
        const config = JSON.parse(value.stdout);
        if (config === null) return {};
        if (typeof config !== 'object' || Array.isArray(config)
          || ['TCP', 'Web', 'Foreground'].some(key => config[key] != null
            && (typeof config[key] !== 'object' || Array.isArray(config[key])))) throw new Error('serve config');
        return config;
      };
      const owned = (config, port) => record?.port === port && (
        portState(config, port, record.targetPort) === 'ours'
        || (record.pendingTargetPort && portState(config, port, record.pendingTargetPort) === 'ours')
      );
      let config = await read();
      if (record && portState(config, record.port, targetPort) === 'ours'
          && owned(config, record.port)) {
        return result('ready', '手机可以连接这台设备。', `https://${status.dnsName}:${record.port}`);
      }
      if (!open) return result('none', '这台的手机访问还没有就绪。');
      const tried = new Set();
      for (let attempt = 0; attempt < 3; attempt++) {
        let port = attempt === 0 && record ? record.port : await this.findOpenPort();
        while (tried.has(port)) port = port === 65535 ? 1024 : port + 1;
        tried.add(port);
        config = await read();
        const state = owned(config, port) ? 'ours' : portState(config, port, null);
        if (state === 'foreign') continue;
        if (state === 'free') {
          const listening = await ssh.listeningPorts();
          if (listening.code !== 0 || listening.tooLarge) return result('error', '读不到那台正在监听的端口，未开启手机访问。');
          const ports = new Set();
          for (const line of listening.stdout.split('\n').filter(Boolean)) {
            const fields = line.trim().split(/\s+/);
            const match = fields[3]?.match(/:(\d+)$/);
            if (fields.length < 5 || !match || !validPort(Number(match[1]))) return result('error', '无法识别那台正在监听的端口，未开启手机访问。');
            ports.add(Number(match[1]));
          }
          if (ports.has(port)) continue;
        }
        const latest = this.records();
        latest[id] = state === 'ours'
          ? { port, targetPort: record.targetPort, pendingTargetPort: targetPort }
          : { port, targetPort };
        this.save(latest);
        const applied = await ssh.tailscale('on', port, targetPort);
        if (applied.code !== 0 || applied.tooLarge) {
          const text = `${applied.stderr}\n${applied.stdout}`;
          if (/access denied|permission denied|To not require root, use 'sudo tailscale set --operator=/i.test(text)) return result('no-operator', '请在那台运行 sudo tailscale set --operator=$USER 后重试。');
          if (/address already in use|cannot serve web; already serving TCP/i.test(text)) continue;
          return result('error', '开启 Tailscale Serve 失败，请检查那台的 Tailscale 状态。');
        }
        config = await read();
        if (portState(config, port, targetPort) === 'ours') {
          const confirmed = this.records();
          confirmed[id] = { port, targetPort };
          this.save(confirmed);
          return result('ready', '手机可以连接这台设备。', `https://${status.dnsName}:${port}`);
        }
        return result('error', '开启后读回的 Serve 配置不匹配。');
      }
      return result('conflict', '换了三个端口仍被占用，请检查那台的端口占用。');
    } catch (error) {
      if (error?.code === 'device_offline') return result('unreachable', '这台设备的 SSH 已断开。');
      return result('error', '读写手机访问设置失败，请检查设备和 Tailscale 状态。');
    }
  }
}

module.exports = RemotePhoneDoor;
