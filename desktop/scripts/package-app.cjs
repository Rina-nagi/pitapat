const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const packageCdp = require('./package-cdp.cjs');
const identity = require('../main/AppIdentity');

const electron = 'process.getBuiltinModule("module").createRequire(process.execPath)("electron")';
const sourceBundle = path.resolve(__dirname, '../node_modules/electron/dist/Electron.app');
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function processInfo(pid) {
  try {
    const raw = execFileSync('/bin/ps', ['-o', 'lstart=,command=', '-p', String(pid)], { encoding: 'utf8' });
    const match = raw.match(/^\s*(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+([\s\S]*)$/);
    if (!match) throw new Error(`Could not read process identity: ${pid}`);
    return { pid, born: match[1], command: match[2].trim() };
  } catch (error) {
    try { process.kill(pid, 0); } catch (probe) { if (probe.code === 'ESRCH') return null; }
    throw error;
  }
}

function descendants(pid) {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const found = new Set([pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const [child, parent] of rows) if (found.has(parent) && !found.has(child)) { found.add(child); changed = true; }
  }
  return [...found].map(processInfo).filter(Boolean);
}

class PackageApp {
  constructor({ executable, args, home, evidence, packageRoot }) {
    const root = fs.realpathSync(packageRoot);
    for (const directory of [home, evidence]) {
      const relative = path.relative(root, path.resolve(directory));
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'App test paths must be inside the private package directory.');
    }
    this.packageRoot = root;
    this.executable = fs.realpathSync(executable);
    this.bundle = path.resolve(path.dirname(this.executable), '../..');
    // 借来的依赖可能是软链；按实际依赖目录保护源树，不能按当前工作树判断。
    this.sourceRoot = path.resolve(fs.realpathSync(path.resolve(__dirname, '../node_modules')), '../..');
    this.sourceBundle = fs.realpathSync(sourceBundle);
    assert.ok(this.bundle === this.sourceBundle || this.bundle.startsWith(`${root}${path.sep}`));
    assert.ok(this.bundle === this.sourceBundle || !this.executable.startsWith(`${this.sourceRoot}${path.sep}`));
    this.args = args;
    this.home = fs.realpathSync(home);
    this.data = path.join(this.home, 'Library/Application Support', identity.internalName);
    this.evidence = evidence;
    fs.mkdirSync(evidence, { mode: 0o700 });
    this.env = {
      HOME: this.home, CFFIXED_USER_HOME: this.home, CLAUDE_CONFIG_DIR: path.join(this.home, 'claude'),
      PATH: `${path.join(this.home, 'fake-bin')}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: path.join(this.home, 'tmp'), ZDOTDIR: this.home, LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
      PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
    };
    this.child = null;
    this.main = null;
    this.renderer = null;
    this.fd = null;
    this.processes = new Map();
    this.rootInfo = null;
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

  homeGuard(args) {
    const output = execFileSync('python3', ['-B', path.join(__dirname, 'mac-home-guard.py'), ...args], {
      encoding: 'utf8', timeout: 120_000,
      env: { HOME: os.userInfo().homedir, PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
    });
    process.stdout.write(output);
  }

  assertAlive() {
    if (this.spawnError) throw this.spawnError;
    if (this.child.exitCode !== null || this.child.signalCode !== null) throw new Error(`Isolated App exited before verification: ${this.child.exitCode ?? this.child.signalCode}`);
  }

  async spawn(args) {
    this.fd = fs.openSync(path.join(this.evidence, 'app.log'), 'wx', 0o600);
    this.child = spawn(this.executable, args, { env: this.env, stdio: ['ignore', this.fd, this.fd] });
    this.child.on('error', error => { this.spawnError = error; });
    await new Promise((resolve, reject) => { this.child.once('spawn', resolve); this.child.once('error', reject); });
    this.rootInfo = processInfo(this.child.pid);
    this.checkpoint();
  }

  checkpoint() {
    if (!this.rootInfo) return;
    const current = processInfo(this.rootInfo.pid);
    if (current?.born === this.rootInfo.born) for (const info of descendants(this.rootInfo.pid)) this.processes.set(info.pid, info);
  }

  signal(info, kind) {
    const current = processInfo(info.pid);
    if (!current) return;
    assert.equal(current.born, info.born, `PID was reused: ${info.pid}`);
    assert.ok(!current.command.includes(`${this.sourceRoot}${path.sep}`), `Refusing to kill PID under the dependency source tree: ${info.pid} ${current.command}`);
    assert.ok(!current.command.includes('/Applications/KimiCU.app'), `Refusing to kill the real KimiCU process: ${info.pid} ${current.command}`);
    assert.ok([this.home, this.bundle, this.packageRoot].some(root => current.command.includes(root)),
      `Refusing to kill PID without an owned path: ${info.pid} ${current.command}`);
    process.kill(info.pid, kind);
  }

  async enter() {
    if (this.bundle !== this.sourceBundle) {
      this.homeGuard(['snapshot', path.join(this.evidence, 'preferences-before.json'), identity.internalName, identity.appId]);
    }
    const [mainPort, rendererPort] = await PackageApp.ports();
    await this.spawn([`--inspect-brk=127.0.0.1:${mainPort}`, `--remote-debugging-port=${rendererPort}`, '--remote-debugging-address=127.0.0.1', ...this.args]);
    const target = await PackageApp.until(async () => {
      this.assertAlive();
      try {
        const response = await fetch(`http://127.0.0.1:${mainPort}/json/list`, { signal: AbortSignal.timeout(1000) });
        return (await response.json())[0];
      } catch { return null; }
    }, 'official App main-process debugger', 30_000);
    this.main = await packageCdp(target.webSocketDebuggerUrl);
    await this.main.send('Debugger.enable', {});
    await this.main.send('Runtime.runIfWaitingForDebugger', {});
    const pause = await PackageApp.until(() => this.main.paused, 'official entry is paused before product code', 10_000);
    const before = await this.main.send('Debugger.evaluateOnCallFrame', { callFrameId: pause.callFrames[0].callFrameId,
      expression: `(() => { const { app } = ${electron}; return { home: process.env.HOME, appData: app.getPath('appData'), executable: process.execPath }; })()`, returnByValue: true });
    if (before.exceptionDetails) throw new Error(JSON.stringify(before.exceptionDetails));
    this.save('before-entry.json', before.result.value);
    assert.equal(fs.realpathSync(before.result.value.home), this.home);
    assert.equal(path.resolve(before.result.value.appData), path.join(this.home, 'Library/Application Support'), 'Native appData escaped fake HOME; product entry remains paused.');
    assert.equal(fs.realpathSync(before.result.value.executable), this.executable);
    await this.main.send('Debugger.resume', {});
    return rendererPort;
  }

  async start() {
    const rendererPort = await this.enter();
    const current = await PackageApp.until(async () => {
      this.assertAlive();
      const value = await this.main.evaluate(`(() => { const { app } = ${electron}; return { name: app.getName(), userData: app.getPath('userData'), home: app.getPath('home'), logs: app.getPath('logs'), appPath: app.getAppPath(), packaged: app.isPackaged, version: app.getVersion() }; })()`);
      if (value.name !== identity.internalName) return null;
      try {
        return fs.realpathSync(value.userData) === fs.realpathSync(this.data) ? value : null;
      } catch {
        return null;
      }
    }, 'official identity and userData are set', 15_000);
    this.save('runtime-paths.json', current);
    assert.equal(fs.realpathSync(current.userData), fs.realpathSync(this.data));
    assert.equal(fs.realpathSync(current.home), this.home);
    assert.ok(path.resolve(current.logs).startsWith(`${this.home}${path.sep}`));
    const ready = await PackageApp.until(() => {
      this.assertAlive();
      return fs.existsSync(path.join(this.data, 'config.json')) && fs.existsSync(path.join(this.data, 'auth.json'));
    }, 'official App configuration in fake userData', 30_000);
    assert.ok(ready);
    const config = JSON.parse(fs.readFileSync(path.join(this.data, 'config.json'), 'utf8'));
    assert.equal(fs.realpathSync(path.dirname(config.dbPath)), this.data);
    this.token = JSON.parse(fs.readFileSync(path.join(this.data, 'auth.json'), 'utf8')).token;
    this.base = `http://127.0.0.1:${config.port}`;
    this.health = await PackageApp.until(async () => {
      this.assertAlive();
      try { const result = await fetch(`${this.base}/healthz`, { signal: AbortSignal.timeout(1000) }); return result.ok && await result.json(); }
      catch { return null; }
    }, 'packaged backend healthz', 45_000);
    this.save('health.json', this.health);
    const page = await PackageApp.until(async () => {
      this.assertAlive();
      try {
        const list = await (await fetch(`http://127.0.0.1:${rendererPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        return list.find(item => item.type === 'page' && item.url.startsWith('file:'));
      } catch { return null; }
    }, 'official renderer page', 30_000);
    this.renderer = await packageCdp(page.webSocketDebuggerUrl);
    await this.renderer.send('Log.enable', {});
    await this.renderer.send('Runtime.enable', {});
    await PackageApp.until(() => this.renderer.evaluate('typeof window.mousecrew?.openTerminal === "function"'), 'official preload', 15_000);
    this.checkpoint();
    console.log(`ISOLATED_APP_READY pid=${this.child.pid} packaged=${current.packaged} userData=${current.userData}`);
    return current;
  }

  async api(method, route, body) {
    const response = await fetch(this.base + route, { method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${route}: HTTP ${response.status}: ${await response.text()}`);
    return response.json();
  }

  async duplicate(executable, args) {
    const other = new PackageApp({ executable, args, home: this.home, evidence: path.join(this.evidence, 'duplicate'), packageRoot: this.packageRoot });
    try {
      await other.enter();
      other.main.close();
      await PackageApp.until(() => other.child.exitCode !== null || other.child.signalCode !== null, 'second App exits under the same userData lock', 10_000);
      assert.equal(other.child.exitCode, 0);
      assert.equal(other.child.signalCode, null);
      this.assertAlive();
      assert.ok((await fetch(`${this.base}/healthz`, { signal: AbortSignal.timeout(3000) })).ok);
      this.save('single-instance.json', { firstPid: this.child.pid, secondPid: other.child.pid, secondExit: other.child.exitCode, firstStillReady: true });
    } finally { await other.stop(); }
  }

  async stop() {
    this.renderer?.close();
    this.checkpoint();
    const owned = [...this.processes.values()];
    // 收场第一步就核快照，在请 App 退出和任何信号之前。
    assert.ok(!owned.some(info => info.command.includes('/Applications/KimiCU.app')),
      `Refusing to continue: the isolated App started the real KimiCU process: ${owned.filter(info => info.command.includes('/Applications/KimiCU.app')).map(info => `${info.pid} ${info.command}`).join('; ')}`);
    try {
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
        if (this.main) {
          try { await this.main.evaluate(`setTimeout(() => ${electron}.app.quit(), 10); true`); }
          catch (error) { console.log(`APP_QUIT_REQUEST_FAILED ${error.message}`); }
        }
        this.main?.close();
        await PackageApp.until(() => this.child.exitCode !== null || this.child.signalCode !== null, 'own App quits', 10_000).catch(() => {
          const root = owned.find(item => item.pid === this.child.pid);
          if (root) this.signal(root, 'SIGTERM');
        });
      } else this.main?.close();
      const quiescent = await PackageApp.until(() => owned.every(info => !processInfo(info.pid)), 'own processes leave after quit', 10_000)
        .then(() => true, () => false);
      if (!quiescent) console.log('APP_CHILDREN_STILL_RUNNING after quit; they get signalled below');
      for (const info of owned.reverse()) {
        for (const kind of ['SIGTERM', 'SIGKILL']) {
          if (!processInfo(info.pid)) break;
          this.signal(info, kind);
          await sleep(250);
        }
        assert.equal(processInfo(info.pid), null, `Own process did not exit: ${info.pid}`);
      }
      this.save('cleanup.json', { processes: owned.map(({ pid, born }) => ({ pid, born })), remaining: 0 });
      if (this.child && this.bundle !== this.sourceBundle) {
        this.homeGuard(['clean-preferences', path.join(this.evidence, 'preferences'), identity.appId,
          path.join(this.evidence, 'preferences-before.json')]);
      }
    } finally {
      if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
    }
  }
}

module.exports = PackageApp;
