const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const identity = require('../main/AppIdentity');
const packageCdp = require('./package-cdp.cjs');

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');

function queryProcesses() {
  const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const raw = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024,
  }).trim();
  if (!raw) return [];
  const rows = JSON.parse(raw);
  return (Array.isArray(rows) ? rows : [rows]).filter(row => row.ProcessId && row.CommandLine);
}

class WinPackageApp {
  constructor({ executable, home, evidence, packageRoot }) {
    if (process.platform !== 'win32') throw new Error('The Windows App harness only runs on Windows.');
    const root = fs.realpathSync(packageRoot);
    for (const directory of [home, evidence]) {
      const relative = path.relative(root, path.resolve(directory));
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'App test paths must be inside the private evidence directory.');
    }
    this.packageRoot = root;
    this.executable = fs.realpathSync(executable);
    this.home = fs.realpathSync(home);
    this.data = path.join(this.home, 'AppData', 'Roaming', identity.internalName);
    this.evidence = evidence;
    fs.mkdirSync(evidence, { mode: 0o700 });
    this.env = {
      ...process.env,
      USERPROFILE: this.home, HOME: this.home,
      APPDATA: path.join(this.home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(this.home, 'AppData', 'Local'),
      TEMP: path.join(this.home, 'temp'), TMP: path.join(this.home, 'temp'),
      CLAUDE_CONFIG_DIR: path.join(this.home, 'claude'),
      ELECTRON_ENABLE_LOGGING: '1',
      Path: [path.join(this.home, 'fake-bin'), process.env.Path || process.env.PATH || ''].filter(Boolean).join(';'),
      PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
    };
    this.child = null;
    this.renderer = null;
    this.port = null;
    this.fd = null;
  }

  static async until(action, label, milliseconds) {
    const end = Date.now() + milliseconds;
    while (Date.now() < end) {
      const result = await action();
      if (result) return result;
      await sleep(150);
    }
    throw new Error(`Timed out: ${label}`);
  }

  static async ports() {
    const servers = [net.createServer(), net.createServer()];
    try {
      for (const server of servers) await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      return servers.map(server => server.address().port);
    } finally {
      for (const server of servers) if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  }

  save(name, value) {
    fs.writeFileSync(path.join(this.evidence, name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }

  assertAlive() {
    if (this.spawnError) throw this.spawnError;
    if (this.child.exitCode !== null || this.child.signalCode !== null) throw new Error(`Isolated App exited before verification: ${this.child.exitCode ?? this.child.signalCode}`);
  }

  owned() {
    const name = path.basename(this.executable).toLowerCase();
    const roots = [path.dirname(this.executable).toLowerCase(), this.executable.toLowerCase(), this.packageRoot.toLowerCase()];
    return queryProcesses().filter(row => row.Name.toLowerCase() === name
      && roots.some(root => row.CommandLine.toLowerCase().includes(root)));
  }

  async spawn(args) {
    this.fd = fs.openSync(path.join(this.evidence, 'app.log'), 'wx', 0o600);
    this.child = spawn(this.executable, args, { cwd: this.home, env: this.env, stdio: ['ignore', this.fd, this.fd], windowsHide: true });
    this.child.on('error', error => { this.spawnError = error; });
    await new Promise((resolve, reject) => { this.child.once('spawn', resolve); this.child.once('error', reject); });
  }

  async start() {
    const [port] = await WinPackageApp.ports();
    this.port = port;
    await this.spawn([`--remote-debugging-port=${port}`, '--enable-logging']);
    const ready = await WinPackageApp.until(async () => {
      this.assertAlive();
      return fs.existsSync(path.join(this.data, 'config.json')) && fs.existsSync(path.join(this.data, 'auth.json'));
    }, 'official App configuration in the fake profile', 240_000).catch(async error => {
      await this.captureStartFailure(port).catch(extra => { error.captureError = extra.message; });
      throw error;
    });
    assert.ok(ready);
    const config = JSON.parse(fs.readFileSync(path.join(this.data, 'config.json'), 'utf8'));
    assert.equal(fs.realpathSync(path.dirname(config.dbPath)).toLowerCase(), fs.realpathSync(this.data).toLowerCase());
    this.token = JSON.parse(fs.readFileSync(path.join(this.data, 'auth.json'), 'utf8')).token;
    this.base = `http://127.0.0.1:${config.port}`;
    this.health = await WinPackageApp.until(async () => {
      this.assertAlive();
      try { const result = await fetch(`${this.base}/healthz`, { signal: AbortSignal.timeout(1000) }); return result.ok && await result.json(); }
      catch { return null; }
    }, 'packaged backend healthz', 180_000);
    this.save('health.json', this.health);
    this.save('config.json', { userData: this.data, port: config.port, dbPath: config.dbPath, version: this.health.version });
    const page = await WinPackageApp.until(async () => {
      this.assertAlive();
      try {
        const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        return list.find(item => item.type === 'page' && item.url.startsWith('file:'));
      } catch { return null; }
    }, 'official renderer page', 120_000);
    this.renderer = await packageCdp(page.webSocketDebuggerUrl);
    await this.renderer.send('Log.enable', {});
    await this.renderer.send('Runtime.enable', {});
    await WinPackageApp.until(() => this.renderer.evaluate('typeof window.mousecrew?.openTerminal === "function"'), 'official preload', 60_000);
    console.log(`ISOLATED_APP_READY pid=${this.child.pid} userData=${this.data} version=${this.health.version}`);
    return { userData: this.data, version: this.health.version, appData: this.env.APPDATA, executable: this.executable };
  }

  async captureStartFailure(port) {
    const failure = { pid: this.child?.pid ?? null, userData: this.data, userDataEntries: null, processes: null, pageText: null };
    try { failure.userDataEntries = fs.readdirSync(this.data).sort(); } catch (error) { failure.userDataEntries = error.code; }
    failure.processes = queryProcesses().filter(row => row.Name.toLowerCase() === path.basename(this.executable).toLowerCase())
      .map(row => ({ pid: row.ProcessId, command: row.CommandLine.slice(0, 300) }));
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
      const page = list.find(item => item.type === 'page');
      if (page) {
        const socket = await packageCdp(page.webSocketDebuggerUrl);
        failure.pageText = await socket.evaluate('document.body ? document.body.innerText : document.documentElement.outerHTML');
        socket.close();
      }
    } catch (error) { failure.devtoolsError = error.message; }
    this.save('start-failure.json', failure);
    console.log(`START_FAILURE ${JSON.stringify(failure).slice(0, 4000)}`);
  }

  async api(method, route, body) {
    const response = await fetch(this.base + route, { method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`${route}: HTTP ${response.status}: ${await response.text()}`);
    return response.json();
  }

  async stop() {
    this.renderer?.close();
    try {
      this.renderer?.close();
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
        try {
          execFileSync(taskkill, ['/PID', String(this.child.pid), '/T', '/F'], { encoding: 'utf8', timeout: 60_000, stdio: 'pipe' });
        } catch (error) {
          // A child that already exited (or a console host that refuses) is not a reason to lose the run.
          console.log(`TASKKILL_INCOMPLETE ${(error.stdout || error.message || '').toString().split('\n')[0]}`);
        }
        await WinPackageApp.until(() => this.child.exitCode !== null || this.child.signalCode !== null, 'own App tree is stopped', 30_000).catch(() => {});
      }
      const remaining = await (async () => {
        for (let attempt = 0; attempt < 15; attempt++) {
          const rows = this.owned();
          if (rows.length === 0) return rows;
          await sleep(2000);
        }
        return this.owned();
      })();
      assert.deepEqual(remaining.map(row => ({ pid: row.ProcessId, command: row.CommandLine.slice(0, 200) })), [], 'Owned processes remain after the App quit.');
      this.save('cleanup.json', { remaining: remaining.length, childExit: this.child.exitCode });
    } finally {
      if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
    }
  }
}

module.exports = WinPackageApp;