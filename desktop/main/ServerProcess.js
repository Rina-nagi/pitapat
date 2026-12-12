const { app, utilityProcess } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const BackendWatchdog = require('./BackendWatchdog');
const BackendStartup = require('./BackendStartup');
const BrowserPopout = require('./BrowserPopout');
const createMainWindow = require('./createMainWindow');
const findOpenPort = require('./findOpenPort');
const agentsAtWork = require('./agentsAtWork');
const writeAppConfig = require('./writeAppConfig');
const startFailure = require('./startFailure');

// 打包成 asar 时主进程自己在 <resources>/app.asar/desktop/main 里，后台那一半在旁边的
// app.asar.unpacked；入口和 cwd 都是 utilityProcess 交给别人的，只能是盘上的真路径。
// 判「在不在包里」看路径里有没有 app.asar 这一节：Electron 的 fs 会把 app.asar 报成目录，statSync 看不出来。
function backendPaths(appRoot) {
  const root = appRoot.split(path.sep).includes('app.asar') ? `${appRoot}.unpacked` : appRoot;
  return { root, server: path.join(root, 'src', 'server.js') };
}

const backend = backendPaths(path.join(__dirname, '..', '..'));
const REPOSITORY_ROOT = backend.root;
const SERVER_PATH = backend.server;
const MAX_CRASHES = 3;
const STABLE_UPTIME_MS = 5 * 60_000;
const REPORT_TIMEOUT_MS = 5_000;
// 停后台：Windows 上 kill 是直接结束，后台挂在 SIGINT/SIGTERM 上的收尾一行都不跑。所以
// Windows 先请后台自己收尾——门在 src/lib/shutdown-request.js，只有拿着后台令牌的那一方
// 叫得动——答了 202 给它 10 秒，没答上（还在起、或者已经过了收尾关连接那一下）给它 3 秒，
// 到点还没退就直接结束。Mac / Linux 照旧一个信号。
const SHUTDOWN_PATH = '/api/server/shutdown';
const SHUTDOWN_REQUEST_MS = 2_000;
const SHUTDOWN_GRACE_MS = 10_000;
const SHUTDOWN_BLIND_MS = 3_000;
const KILL_WAIT_MS = 2_000;
const APP_PI_ENV = Object.freeze({
  entry: 'MOUSECREW_LOGIN_PI_ENTRY',
  cli: 'MOUSECREW_LOGIN_PI_CLI',
  executable: 'MOUSECREW_LOGIN_PI_EXECUTABLE',
  authDir: 'MOUSECREW_LOGIN_PI_AUTH_DIR',
});

function tail(lines, limit = 12) {
  return lines.slice(-limit).join('\n');
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function bundledPiEnvironment(userData) {
  try {
    const roots = require.resolve.paths('@earendil-works/pi-coding-agent') || [];
    const packageRoot = roots
      .map(root => path.join(root, '@earendil-works', 'pi-coding-agent'))
      .find(candidate => fs.existsSync(path.join(candidate, 'dist', 'index.js'))
        && fs.existsSync(path.join(candidate, 'dist', 'bundle', 'cli.js')));
    if (!packageRoot) return {};
    const entry = path.join(packageRoot, 'dist', 'index.js');
    const cli = path.join(packageRoot, 'dist', 'bundle', 'cli.js');
    return {
      [APP_PI_ENV.entry]: path.resolve(entry),
      [APP_PI_ENV.cli]: path.resolve(cli),
      [APP_PI_ENV.executable]: path.resolve(process.execPath),
      [APP_PI_ENV.authDir]: path.join(userData, 'pi-agent'),
    };
  } catch {
    return {};
  }
}

function serverEnvironment(userData, configFile, agentsFile) {
  const env = { ...process.env };
  for (const name of Object.values(APP_PI_ENV)) delete env[name];
  delete env.PI_CODING_AGENT_DIR;
  delete env.ELECTRON_RUN_AS_NODE;
  return {
    ...env,
    ...bundledPiEnvironment(userData),
    MOUSECREW_CONFIG: configFile,
    MOUSECREW_AGENTS: agentsFile,
  };
}

class ServerProcess {
  // 这个文件只导出类本身（test/desktop-architecture.test.js 钉着），路径换算是类上的静态口，给测试用。
  static backendPaths(appRoot) {
    return backendPaths(appRoot);
  }

  constructor(browserController) {
    this.browserController = browserController;
    this.userData = app.getPath('userData');
    this.configFile = path.join(this.userData, 'config.json');
    this.agentsFile = path.join(this.userData, 'agents.json');
    this.tokenFile = path.join(this.userData, 'auth.json');
    this.telegramFile = path.join(this.userData, 'telegram.json');
    this.token = null;
    this.port = null;
    this.process = null;
    this.window = null;
    this.browserPopout = new BrowserPopout({
      browserController,
      onState: state => { if (this.window && !this.window.isDestroyed()) this.window.webContents.send('browser:popout-state', state); },
      onReturn: value => this.window.webContents.send('browser:popout-return', value),
    });
    this.status = { state: 'starting', detail: null, startingSince: null };
    this.version = null;
    this.capabilities = [];
    this.statusListeners = new Set();
    this.stderr = [];
    this.crashes = 0;
    this.readySince = null;
    this.failure = null;
    this.intentional = new WeakSet();
    this.healthTimeouts = new WeakSet();
    this.stuckKilled = new WeakMap();
    this.restartPromise = null;
    this.stopping = false;
    this.pendingStuckReport = null;
    this.stuckSequence = 0;
    this.backendWatchdog = new BackendWatchdog({
      probe: signal => fetch(`${this.connection().baseUrl}/healthz`, { signal }),
      onStuck: incident => this._backendStuck(incident),
    });
  }

  async prepare() {
    fs.mkdirSync(this.userData, { recursive: true });
    this.port = await findOpenPort();
    this.token = writeAppConfig({
      userData: this.userData,
      configFile: this.configFile,
      tokenFile: this.tokenFile,
      telegramFile: this.telegramFile,
      port: this.port,
    });
  }

  connection() {
    return { baseUrl: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  backendLogFile() {
    const config = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    if (typeof config.dbPath !== 'string' || !config.dbPath) throw new Error('dbPath is missing');
    const dbPath = path.resolve(path.dirname(this.configFile), config.dbPath);
    return path.join(path.dirname(dbPath), 'server-log.jsonl');
  }

  broadcast(state, detail = null) {
    this.status = {
      state, detail,
      startingSince: state === 'starting' || state === 'restarting' ? this.status.startingSince ?? Date.now() : null,
    };
    const deviceStatus = this.deviceStatus();
    for (const listener of this.statusListeners) listener(deviceStatus);
  }

  deviceStatus() {
    return {
      ...this.status,
      version: this.version,
      capabilities: [...this.capabilities],
      failure: this.failure,
    };
  }

  onStatus(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  launch(state = 'starting') {
    if (this.stopping || this.process) return;
    this.version = null;
    this.capabilities = [];
    this.readySince = null;
    this.broadcast(state);
    this.ensureWindow();
    let child;
    try {
      child = utilityProcess.fork(SERVER_PATH, [], {
        cwd: REPOSITORY_ROOT,
        env: serverEnvironment(this.userData, this.configFile, this.agentsFile),
        serviceName: 'mousecrew-server',
        stdio: 'pipe',
      });
    } catch (error) {
      this.stderr = [error.message];
      this.crashes += 1;
      if (this.crashes >= MAX_CRASHES) {
        this._giveUp(tail(this.stderr));
      } else {
        this.broadcast('restarting');
        setTimeout(() => this.launch('restarting'), 250);
      }
      return;
    }
    this.process = child;
    this.stderr = [];
    child.stdout.on('data', () => {});
    child.stderr.on('data', (chunk) => {
      this.stderr.push(...chunk.toString().split(/\r?\n/).filter(Boolean));
      if (this.stderr.length > 40) this.stderr = this.stderr.slice(-40);
    });
    child.on('message', (message) => this.handleBrowserMessage(child, message));
    child.once('exit', (code) => this.onExit(child, code));
    this.waitForHealth(child);
  }

  async handleBrowserMessage(child, message) {
    if (!message || message.type !== 'browser:request'
        || typeof message.requestId !== 'string') return;
    try {
      const args = message.args && typeof message.args === 'object' ? message.args : {};
      let result;
      switch (message.command) {
        case 'navigate': result = await this.browserController.navigate(args.url); break;
        case 'back': result = await this.browserController.back(); break;
        case 'snapshot': result = await this.browserController.snapshot(); break;
        case 'click': result = await this.browserController.click(args.ref); break;
        case 'fill': result = await this.browserController.fill(args.ref, args.value); break;
        case 'type': result = await this.browserController.type(args.ref, args.value); break;
        case 'press': result = await this.browserController.press(args.key); break;
        case 'screenshot': result = await this.browserController.screenshot(); break;
        case 'state': result = this.browserController.getState(); break;
        default: throw new Error(`Unknown browser command: ${String(message.command)}`);
      }
      child.postMessage({ type: 'browser:response', requestId: message.requestId, result });
    } catch (error) {
      child.postMessage({
        type: 'browser:response', requestId: message.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async waitForHealth(child) {
    const health = await new BackendStartup(child,
      signal => fetch(`${this.connection().baseUrl}/healthz`, { signal })).wait();
    if (this.process !== child) return;
    if (!health) {
      this.healthTimeouts.add(child);
      await this._stopBackend(child, { waitForExit: false });
      return;
    }
    this.version = typeof health.version === 'string' ? health.version : null;
    this.capabilities = Array.isArray(health.capabilities)
      ? [...new Set(health.capabilities.filter(item => typeof item === 'string'))] : [];
    this.failure = null;
    this.readySince = performance.now();
    this.broadcast('ready');
    this.backendWatchdog.start();
    void this._sendPendingStuckReport(child);
  }

  _nextCrashCount(child) {
    if (this.stuckKilled.has(child)) return this.stuckKilled.get(child);
    if (this.readySince !== null && performance.now() - this.readySince >= STABLE_UPTIME_MS) return 1;
    return this.crashes + 1;
  }

  onExit(child, code) {
    if (this.process !== child) return;
    this.backendWatchdog.stop();
    this.process = null;
    if (this.intentional.has(child) || this.stopping) return;

    const detail = tail(this.stderr) || `Server exited with code ${code}.`;
    // 这台已经有后台在跑：再起三回也是同一下降，直接停下给出这一种失败。
    if (startFailure.isPermanent(startFailure.classify(detail))) {
      this._giveUp(detail);
      return;
    }
    this.crashes = this._nextCrashCount(child);
    if (this.crashes >= MAX_CRASHES) {
      this._giveUp(detail, this.healthTimeouts.has(child) ? 'health_timeout' : undefined);
      return;
    }
    this.broadcast('restarting');
    setTimeout(() => this.launch('restarting'), 250);
  }

  _giveUp(detail, kind = startFailure.classify(detail)) {
    this.failure = {
      at: new Date().toISOString(),
      kind,
      message: startFailure.redact(detail),
    };
    this.broadcast('error', detail);
    this.ensureWindow();
  }

  _backendStuck(incident) {
    const child = this.process;
    if (!child || this.status.state !== 'ready' || this.restartPromise || this.stopping
        || this.stuckKilled.has(child)) return;
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) return;
    const pending = this.pendingStuckReport;
    const killedAt = new Date().toISOString();
    const report = {
      id: `backend-stuck-${Date.now()}-${++this.stuckSequence}`,
      lastHealthyAt: incident.lastHealthyAt,
      firstKilledAt: pending?.firstKilledAt || pending?.killedAt || killedAt,
      killedAt,
      stuckSeconds: Math.max(0, Math.round(incident.stuckForMs / 1000)),
      crashCount: this._nextCrashCount(child),
      times: pending ? (Number.isInteger(pending.times) ? pending.times : 1) + 1 : 1,
    };
    try { process.kill(pid, 'SIGKILL'); }
    catch { return; }
    this.stuckKilled.set(child, report.crashCount);
    this.pendingStuckReport = report;
  }

  async _sendPendingStuckReport(child) {
    const report = this.pendingStuckReport;
    if (!report || this.process !== child || this.status.state !== 'ready') return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REPORT_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await fetch(`${this.connection().baseUrl}/api/agents/backend-stuck`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(report),
        signal: controller.signal,
      });
      if (response.ok && this.pendingStuckReport?.id === report.id) {
        this.pendingStuckReport = null;
      }
    } catch { /* the next ready backend retries the same report */ }
    finally { clearTimeout(timeout); }
  }

  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return;
    this.window = createMainWindow({
      port: this.port,
      browserPopout: this.browserPopout,
      boundsFile: path.join(app.getPath('userData'), 'main-window-bounds.json'),
      beforeReload: () => { this.browserPopout.closeNow(); this.browserController.hide(); },
      isStopping: () => this.stopping,
      onLoaded: (window) => {
        window.show();
      },
      onClosed: () => {
        this.browserPopout.closeNow();
        this.browserController.detachWindow();
        this.browserPopout.attachMainWindow(null);
        this.window = null;
      },
    });
    this.browserPopout.attachMainWindow(this.window);
    this.browserController.attachWindow(this.window);
  }

  reloadWindow() {
    this.window?.recovery.reload();
  }

  async statuses() {
    const response = await fetch(`${this.connection().baseUrl}/api/agents/status`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!response.ok) throw new Error(`Status request failed with HTTP ${response.status}`);
    return response.json();
  }

  async waitUntilIdle() {
    while (!this.stopping) {
      try {
        if (agentsAtWork(await this.statuses()).length === 0) {
          await this.restart();
          return;
        }
      } catch (error) {
        this.broadcast('error', error.message);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async restart() {
    if (this.restartPromise) return this.restartPromise;
    this.backendWatchdog.stop();
    this.restartPromise = (async () => {
      this.crashes = 0;
      this.broadcast('restarting');
      const child = this.process;
      if (child) {
        this.intentional.add(child);
        await this._stopBackend(child);
        if (this.process === child) this.process = null;
      }
      this.launch('restarting');
    })();
    try {
      await this.restartPromise;
    } finally {
      this.restartPromise = null;
    }
  }

  stop() {
    this.stopping = true;
    this.browserPopout.closeNow();
    this.backendWatchdog.stop();
    const child = this.process;
    if (!child) return undefined;
    this.intentional.add(child);
    this.process = null;
    return process.platform === 'win32' ? this._stopBackend(child)
      : Promise.race([this._stopBackend(child), delay(SHUTDOWN_GRACE_MS)]);
  }

  // Mac / Linux：照旧一个信号（restart 要等它退干净再起新的）。
  // Windows：先请它自己收尾，限时内没退再直接结束；返回时它已经退了。
  async _stopBackend(child, { waitForExit = true } = {}) {
    const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
    if (process.platform !== 'win32') {
      child.kill();
      if (waitForExit) await exited;
      return;
    }
    const asked = await this._askShutdown();
    if (await Promise.race([exited, delay(asked ? SHUTDOWN_GRACE_MS : SHUTDOWN_BLIND_MS)])) return;
    child.kill();
    await Promise.race([exited, delay(KILL_WAIT_MS)]);
  }

  async _askShutdown() {
    try {
      const response = await fetch(`${this.connection().baseUrl}${SHUTDOWN_PATH}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, Connection: 'close' },
        signal: AbortSignal.timeout(SHUTDOWN_REQUEST_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}

module.exports = ServerProcess;
