const assessBackend = require('./assessBackend');
const LinkForward = require('./LinkForward');
const tailnetMessage = require('../../kit/core/tailnet/tailnetMessage');
const isTailnetName = require('../../kit/core/tailnet/isTailnetName');
const { COMMAND_TIMEOUT_MS } = require('../../kit/core/tailnet/TailscaleCommand');

const LOCAL_PROBE_MS = 5000;
// tailnet 名字要连的那一台，转发口先问 Tailscale（最多 COMMAND_TIMEOUT_MS）再连上游；
// 探测到点比那一步早，掐掉的就成了 abort —— 码到不了 detail，只余「连不上」。
// 别的地址没有那一步，期限照今天 5 秒。判「问不问」用转发口同一个 isTailnetName。
const TAILNET_PROBE_MS = LOCAL_PROBE_MS + COMMAND_TIMEOUT_MS;

class LinkConnection {
  constructor({ id, name, address, viewKey, onChange, fetch: request = fetch, tailnet,
    retryBaseMs = 1000, monitorMs = 5000, probeMs }) {
    this.id = id;
    this.name = name;
    this.address = address;
    this.viewKey = viewKey;
    this.onChange = onChange;
    this.fetch = request;
    this.retryBaseMs = retryBaseMs;
    this.monitorMs = monitorMs;
    this.probeMs = probeMs;
    this.forward = new LinkForward(address, { tailnet });
    this.state = { state: 'connecting', stage: 'check', reason: null, detail: null, retryAt: null,
      version: null, capabilities: [], missing: [], backendProtocol: null, protocolGap: null,
      unknownCapabilities: [], homeBridge: null };
    this.stopped = false;
    this.revoked = false;
    this.attempt = 0;
    this.port = null;
    this.timer = null;
    this.probe = null;
    this.startPromise = null;
    this.opening = null;
    this.stopPromise = null;
  }

  device() {
    return { id: this.id, name: this.name, kind: 'link', role: 'main', enabled: true, ...this.state };
  }

  connection() {
    if (!this.port || !['ready', 'connecting'].includes(this.state.state)) {
      throw Object.assign(new Error('这台设备还没有连接好'), { code: 'device_offline' });
    }
    return { baseUrl: `http://127.0.0.1:${this.port}`, token: this.viewKey };
  }

  setState(state) {
    if (this.stopped) return;
    this.state = { ...this.state, ...state };
    this.onChange();
  }

  start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.open();
    return this.startPromise;
  }

  open() {
    if (this.opening) return this.opening;
    this.opening = this.forward.start().then(port => {
      if (this.stopped) return;
      this.port = port;
      this.onChange();
      void this.check();
    }).catch(() => {
      if (this.stopped) return;
      const delay = Math.min(this.retryBaseMs * (2 ** this.attempt), 60000);
      this.attempt += 1;
      this.setState({ state: 'offline', stage: null,
        reason: 'unreachable', detail: '连不上', retryAt: Date.now() + delay });
      this.schedule(delay);
    }).finally(() => { this.opening = null; });
    return this.opening;
  }

  schedule(delay) {
    if (this.stopped || this.revoked) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void (this.port ? this.check() : this.open()); }, delay);
    this.timer.unref?.();
  }

  async check() {
    if (this.stopped || this.revoked || this.probe || !this.port) return;
    const controller = new AbortController();
    this.probe = controller;
    const timer = setTimeout(() => controller.abort(),
      this.probeMs ?? (isTailnetName(new URL(this.address).hostname) ? TAILNET_PROBE_MS : LOCAL_PROBE_MS));
    timer.unref?.();
    try {
      const base = `http://127.0.0.1:${this.port}`;
      const healthResponse = await this.fetch(`${base}/healthz`, { signal: controller.signal, redirect: 'error' });
      if (!healthResponse.ok) {
        await healthResponse.body?.cancel();
        const code = healthResponse.headers?.get?.('x-mousecrew-link-error');
        if (code) throw Object.assign(new Error(code), { code });
        throw new Error('health unavailable');
      }
      const health = await healthResponse.json();
      if (!health || typeof health !== 'object' || health.ok === false) throw new Error('health unavailable');
      const auth = await this.fetch(`${base}/api/home-group`, {
        headers: { Authorization: `Bearer ${this.viewKey}` }, signal: controller.signal, redirect: 'error',
      });
      await auth.body?.cancel();
      if (this.stopped) return;
      if (auth.status === 401) {
        this.revoked = true;
        this.setState({ state: 'offline', stage: null, reason: 'revoked', detail: '已取消关联', retryAt: null });
        return;
      }
      if (!auth.ok) throw new Error('home unavailable');
      const assessment = assessBackend(health);
      this.attempt = 0;
      this.setState({ state: 'ready', stage: null, reason: null, detail: null, retryAt: null,
        version: typeof health.version === 'string' ? health.version : null,
        capabilities: Array.isArray(health.capabilities) ? health.capabilities.filter(value => typeof value === 'string') : [],
        missing: assessment.missing, backendProtocol: assessment.protocol, protocolGap: assessment.protocolGap,
        unknownCapabilities: assessment.unknownCapabilities,
        homeBridge: health.homeBridge && typeof health.homeBridge.connected === 'boolean' ? health.homeBridge : null });
      this.schedule(this.monitorMs);
    } catch (error) {
      if (this.stopped) return;
      const delay = Math.min(this.retryBaseMs * (2 ** this.attempt), 60000);
      this.attempt += 1;
      // 主设备是 tailnet 名字、本机问不到它的地址时，把是哪一种写进 detail，⑥ 照它说。
      const reason = tailnetMessage(error?.code) ? error.code : 'unreachable';
      this.setState({ state: 'offline', stage: null, reason,
        detail: tailnetMessage(reason) || '连不上',
        retryAt: Date.now() + delay });
      this.schedule(delay);
    } finally {
      clearTimeout(timer);
      if (this.probe === controller) this.probe = null;
    }
  }

  retry() {
    if (this.revoked || this.stopped) return Promise.resolve();
    clearTimeout(this.timer);
    this.timer = null;
    this.setState({ state: 'connecting', stage: 'check', reason: null, detail: null, retryAt: null });
    return this.port ? this.check() : this.open();
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    clearTimeout(this.timer);
    this.probe?.abort();
    this.stopPromise = Promise.resolve(this.opening || this.startPromise).then(() => this.forward.stop());
    return this.stopPromise;
  }
}

module.exports = LinkConnection;
