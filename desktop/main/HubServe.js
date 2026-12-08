const portState = require('./ServePortState');

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class HubServe {
  constructor({ selection, ssh, findOpenPort, logger }) {
    this.selection = selection;
    this.ssh = ssh;
    this.findOpenPort = findOpenPort;
    this.logger = logger;
  }

  failure(result) {
    const output = `${result.stderr}\n${result.stdout}`;
    if (/access denied|permission denied|To not require root, use 'sudo tailscale set --operator=/i.test(output)) {
      return { occupied: false, message: '这台的 Tailscale 不让普通用户开 Serve，成员已改走 SSH；在那台运行一次 sudo tailscale set --operator=$USER 后重新选家' };
    }
    if (/address already in use|cannot serve web; already serving TCP/i.test(output)) {
      return { occupied: true, message: 'Tailscale Serve 的口被占了，成员已改走 SSH；请检查那台的端口占用后重新选家' };
    }
    return { occupied: false, message: 'Tailscale Serve 命令失败或超时，成员已改走 SSH；请检查那台的 Tailscale 状态后重新选家' };
  }

  async read(homeId) {
    try {
      const result = await this.ssh(homeId).tailscale('serve-status', null, null);
      if (result.code !== 0 || result.tooLarge) return { config: null, message: this.failure(result).message };
      const config = JSON.parse(result.stdout);
      if (config === null) return { config: {}, message: null };
      if (!isRecord(config) || ['TCP', 'Web', 'Foreground'].some(key =>
        config[key] !== undefined && config[key] !== null && !isRecord(config[key]))) throw new Error('invalid Serve configuration');
      return { config, message: null };
    } catch {
      return { config: null, message: '读不到这台的 Tailscale Serve 配置，成员使用 SSH；请检查 Tailscale 后重新选家' };
    }
  }


  async ensure(homeId, targetPort) {
    const original = this.selection.snapshot().ports[homeId].serve;
    const tried = new Set();
    for (let attempt = 0; attempt < 3; attempt++) {
      const record = this.selection.snapshot().ports[homeId].serve;
      let port = attempt === 0 && record ? record.port : await this.findOpenPort();
      while (tried.has(port)) port = port === 65535 ? 1024 : port + 1;
      tried.add(port);
      const { config, message } = await this.read(homeId);
      if (!config) return { available: null, changed: false, moved: false, message };
      const state = portState(config, port, record?.port === port ? record.targetPort : null);
      if (state === 'foreign') continue;
      if (state === 'ours' && record.targetPort === targetPort) {
        return { available: true, changed: false, moved: false, port, message: null };
      }
      this.selection.recordServe(homeId, { port, targetPort });
      await this.cleanup();
      if (this.selection.snapshot().cleanup.some(item => item.homeDeviceId === homeId && item.serve)) {
        return { available: false, changed: false, moved: false, message: '旧的 Tailscale Serve 还没收好，成员已改走 SSH；连接恢复后会继续清理，请之后重新选家' };
      }
      let result;
      try { result = await this.ssh(homeId).tailscale('on', port, targetPort); }
      catch { return { available: null, changed: false, moved: false, message: '与这台家的 SSH 连接断了，Serve 操作已记下，连接恢复后会继续' }; }
      if (result.code !== 0 || result.tooLarge) {
        const failure = this.failure(result);
        if (failure.occupied) { await this.cleanup(); continue; }
        return { available: false, changed: false, moved: false, message: failure.message };
      }
      const readback = await this.read(homeId);
      if (readback.config && portState(readback.config, port, targetPort) === 'ours') {
        return { available: true, changed: true, moved: Boolean(original && original.port !== port), port, message: null };
      }
      return { available: readback.config ? false : null, changed: false, moved: false,
        message: readback.message || 'Tailscale Serve 开启后没有生效，成员已改走 SSH；请检查那台的 Serve 配置后重新选家' };
    }
    return { available: false, changed: false, moved: false,
      message: 'Tailscale Serve 换了三个口仍被占用，成员已改走 SSH；请检查那台的端口占用后重新选家' };
  }

  async cleanup() {
    for (const item of this.selection.snapshot().cleanup.filter(entry => entry.serve)) {
      const { port, targetPort } = item.serve;
      const { config } = await this.read(item.homeDeviceId);
      if (!config) continue;
      if (portState(config, port, targetPort) === 'ours') {
        try {
          const result = await this.ssh(item.homeDeviceId).tailscale('off', port, null);
          if (result.code !== 0 || result.tooLarge) throw new Error('Serve close failed');
          const readback = await this.read(item.homeDeviceId);
          if (!readback.config || portState(readback.config, port, targetPort) === 'ours') throw new Error('Serve still open');
        } catch { this.logger('旧家的 Serve 暂未关闭，记录已保留，重新连接后会重试'); continue; }
      }
      this.selection.finishServeCleanup(item);
    }
  }
}

module.exports = HubServe;
