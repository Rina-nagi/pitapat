const { execFile: childExecFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');

const { COMMAND_TIMEOUT_MS, findCommand, run } = require('../../kit/core/tailnet/TailscaleCommand');
const SERVE_PORT = '443';
const CONSENT_FILE = 'phone-serve.json';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDnsName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\.+$/, '');
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(name) ? name.toLowerCase() : null;
}

function parseTailnetStatus(raw) {
  const status = JSON.parse(raw);
  if (!isRecord(status)) return null;
  return {
    running: status.BackendState === 'Running',
    dnsName: normalizeDnsName(status.Self?.DNSName),
    tailnet: normalizeDnsName(status.MagicDNSSuffix),
    magicDnsEnabled: status.CurrentTailnet?.MagicDNSEnabled === true,
    certDomains: Array.isArray(status.CertDomains) ? status.CertDomains : [],
  };
}

function localProxyPort(value) {
  if (typeof value !== 'string') return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1'
      || parsed.username || parsed.password || parsed.search || parsed.hash
      || parsed.pathname !== '/' || !parsed.port) return null;
  const port = Number(parsed.port);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function result(state, url = null, detail = null) {
  return { state, url, detail };
}

class PhoneServe {
  constructor({
    userData,
    port,
    commandPath = null,
    execFile = childExecFile,
    logger = () => {},
    pathEnv = process.env.PATH,
    env = process.env,
  } = {}) {
    if (typeof userData !== 'string' || !userData) throw new TypeError('user data path is required');
    if (typeof port !== 'function') throw new TypeError('server port reader is required');
    if (typeof execFile !== 'function') throw new TypeError('execFile is required');
    if (typeof logger !== 'function') throw new TypeError('logger is required');
    this.userData = userData;
    this.port = port;
    this.commandPath = commandPath;
    this.execFile = execFile;
    this.logger = logger;
    this.pathEnv = pathEnv;
    this.env = env;
    this.enablePromise = null;
    this.syncPromise = null;
  }

  consentPath() {
    return path.join(this.userData, CONSENT_FILE);
  }

  currentPort() {
    const value = this.port();
    if (!Number.isInteger(value) || value <= 0 || value > 65535) return null;
    return value;
  }

  readConsent() {
    let parsed;
    try {
      const stat = fs.statSync(this.consentPath());
      if (process.platform === 'win32') getWindowsPrivateFiles().assert(this.consentPath());
      else if (stat.mode & 0o077) return null;
      parsed = JSON.parse(fs.readFileSync(this.consentPath(), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      return null;
    }
    if (!isRecord(parsed) || parsed.enabled !== true
        || !Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return null;
    return { enabled: true, port: parsed.port };
  }

  writeConsent(port) {
    if (process.platform === 'win32') getWindowsPrivateFiles().ensureDirectory(this.userData);
    else fs.mkdirSync(this.userData, { recursive: true, mode: 0o700 });
    const temporary = path.join(
      this.userData, `.${CONSENT_FILE}.${process.pid}.${Date.now()}.tmp`,
    );
    try {
      fs.writeFileSync(temporary, `${JSON.stringify({ enabled: true, port })}\n`, { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      syncFile(temporary);
      fs.renameSync(temporary, this.consentPath());
      fs.chmodSync(this.consentPath(), 0o600);
      if (process.platform === 'win32') getWindowsPrivateFiles().assert(this.consentPath());
      syncDirectory(this.userData, process.platform);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* best effort cleanup */ }
      throw error;
    }
    const saved = this.readConsent();
    if (!saved || saved.port !== port) throw new Error('phone Serve consent was not persisted');
  }

  urlFor(dnsName, state) {
    if (!dnsName || !['off', 'stale', 'ready', 'conflict'].includes(state)) return null;
    return `https://${dnsName}/m/`;
  }

  stateWithUrl(state, dnsName, detail = null) {
    return result(state, this.urlFor(dnsName, state), detail);
  }

  serveState(raw, dnsName) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return this.stateWithUrl('conflict', dnsName, '无法识别 Serve 配置。'); }
    if (!isRecord(parsed)) return this.stateWithUrl('conflict', dnsName, '无法识别 Serve 配置。');

    const tcp443 = parsed.TCP?.[SERVE_PORT];
    const web = isRecord(parsed.Web) ? parsed.Web : {};
    const web443 = Object.entries(web).filter(([key]) => key.endsWith(`:${SERVE_PORT}`));
    if (!tcp443 && web443.length === 0) return this.stateWithUrl('off', dnsName);
    if (!isRecord(tcp443) || tcp443.HTTPS !== true || web443.length !== 1) {
      return this.stateWithUrl('conflict', dnsName, '443 上有不是 Pitapat 配置的 Serve。');
    }

    const [[hostKey, hostConfig]] = web443;
    const expectedHost = `${dnsName}:${SERVE_PORT}`;
    if (hostKey.toLowerCase() !== expectedHost) {
      return this.stateWithUrl('conflict', dnsName, '443 指向了别的 tailnet 名字。');
    }
    const handlers = hostConfig?.Handlers;
    const rootHandler = handlers?.['/'];
    if (!isRecord(handlers) || Object.keys(handlers).length !== 1
        || !isRecord(rootHandler) || Object.keys(rootHandler).length !== 1
        || !Object.prototype.hasOwnProperty.call(rootHandler, 'Proxy')) {
      return this.stateWithUrl('conflict', dnsName, '443 上有多余或不支持的处理。');
    }
    const proxyPort = localProxyPort(rootHandler.Proxy);
    if (!proxyPort) return this.stateWithUrl('conflict', dnsName, '443 不是 Pitapat 后台的本机代理。');

    const currentPort = this.currentPort();
    const consent = this.readConsent();
    if (proxyPort === currentPort) return this.stateWithUrl('ready', dnsName);
    if (consent && proxyPort === consent.port) {
      return this.stateWithUrl('stale', dnsName);
    }
    return this.stateWithUrl('conflict', dnsName, '443 被别的本机端口占用。');
  }

  async tailnetStatus() {
    const command = findCommand(this);
    if (!command) return result('not-installed', null, '找不到 Tailscale 命令。');
    this.commandPathResolved = command;

    let statusRaw;
    try {
      statusRaw = await run(this, ['status', '--json']);
    } catch {
      this.logEvent('failed', '读取 Tailscale 状态失败');
      return result('error', null, '读取 Tailscale 状态失败。');
    }
    let status;
    try { status = parseTailnetStatus(statusRaw); } catch {
      this.logEvent('failed', 'Tailscale 状态不是有效数据');
      return result('error', null, 'Tailscale 状态不是有效数据。');
    }
    return status || result('not-running', null, 'Tailscale 未登录或未运行。');
  }

  async status() {
    const status = await this.tailnetStatus();
    if (status.state) return status;
    if (!status.running) {
      return result('not-running', null, 'Tailscale 未登录或未运行。');
    }
    const dnsName = status.dnsName;
    if (!dnsName) {
      this.logEvent('failed', '读不到这台电脑在 tailnet 里的名字');
      return result('error', null, '读不到这台电脑在 tailnet 里的名字。');
    }

    let serveRaw;
    try {
      serveRaw = await run(this, ['serve', 'status', '--json']);
    } catch {
      this.logEvent('failed', '读取 Tailscale Serve 状态失败');
      return result('error', null, '读取 Tailscale Serve 状态失败。');
    }
    return this.serveState(serveRaw, dnsName);
  }

  logEvent(event, detail) {
    this.logger(`phone-serve ${event}: ${detail}`);
  }

  async applyServe(status, { persist = false } = {}) {
    const port = this.currentPort();
    if (!port) return result('error', null, '后台端口还没有准备好。');
    if (status.state === 'ready') {
      if (persist) {
        try { this.writeConsent(port); } catch { return result('error', null, '无法保存 Serve 同意设置。'); }
      }
      return status;
    }
    if (status.state === 'conflict') return status;
    if (status.state !== 'off' && status.state !== 'stale') return status;
    try {
      await run(this, ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`]);
    } catch {
      this.logEvent('failed', 'Serve 命令超时或失败');
      return result('error', null, '开启 Tailscale Serve 失败。');
    }
    const next = await this.status();
    if (next.state === 'ready') {
      try { this.writeConsent(port); } catch {
        return result('error', null, '无法保存 Serve 同意设置。');
      }
      this.logEvent('changed', `443 → 本轮后台端口 ${port}`);
    } else if (next.state === 'conflict') this.logEvent('conflict', 'Serve 开启后仍不是 Pitapat 配置');
    return next;
  }

  async enable() {
    if (this.enablePromise) return this.enablePromise;
    this.enablePromise = (async () => {
      const current = await this.status();
      if (current.state === 'conflict') return current;
      return this.applyServe(current, { persist: true });
    })();
    try { return await this.enablePromise; } finally { this.enablePromise = null; }
  }

  async waitForLaunchSync() {
    await this.syncPromise;
  }

  async syncForLaunch() {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = (async () => {
      if (!this.readConsent()) return null;
      const current = await this.status();
      if (current.state === 'conflict') {
        this.logEvent('conflict', '保留现有 Serve，不自动改动');
        return current;
      }
      return this.applyServe(current);
    })();
    try { return await this.syncPromise; } finally { this.syncPromise = null; }
  }
}

module.exports = PhoneServe;
PhoneServe.COMMAND_TIMEOUT_MS = COMMAND_TIMEOUT_MS;
PhoneServe.normalizeDnsName = normalizeDnsName;
PhoneServe.parseTailnetStatus = parseTailnetStatus;
