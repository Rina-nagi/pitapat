'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const Module = require('node:module');
const childProcess = require('node:child_process');
const util = require('node:util');
const { app, BrowserWindow, Menu } = require('electron');
const config = JSON.parse(process.argv[2]);
const INDEX = path.join(__dirname, '..', '..', 'main', 'index.js');
const PRELOAD = path.join(__dirname, '..', '..', 'preload', 'index.js');
const calls = [], diagnostics = [], sshChildren = [], mainLog = [];
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...parts) => {
    mainLog.push(`${level} ${parts.map(part => typeof part === 'string' ? part : util.inspect(part, { depth: 2 })).join(' ').slice(0, 400)}`);
    if (mainLog.length > 300) mainLog.shift();
    original(...parts);
  };
}
const baseSpawn = childProcess.spawn;
const isSsh = file => path.win32.basename(file).toLowerCase() === 'ssh.exe';
childProcess.spawn = function (file, args, options) {
  if (!isSsh(file)) return baseSpawn.apply(this, arguments);
  if (file.toLowerCase() !== config.ssh.toLowerCase()) throw new Error('wrong ssh executable');
  calls.push({ file, args });
  const injected = ['-v', '-F', config.sshConfig, ...args];
  const child = baseSpawn.call(this, file, injected, options);
  const entry = { pid: child.pid, args: injected, output: '', exitCode: null, signalCode: null };
  sshChildren.push(entry);
  child.once('exit', (code, signal) => { entry.exitCode = code; entry.signalCode = signal; });
  child.stderr?.on('data', chunk => { entry.output = (entry.output + chunk.toString()).slice(-4000); });
  if (args.includes('-N')) child.stderr?.on('data', chunk => {
    const text = chunk.toString();
    diagnostics.push(text);
    fs.appendFileSync(path.join(process.env.CHECK_RESULT_DIR || config.root, 'mou792-ssh-channel.log'), text);
  });
  return child;
};
const pty = require('node-pty');
const basePtySpawn = pty.spawn;
pty.spawn = function (file, args, options) {
  if (!isSsh(file)) return basePtySpawn.apply(this, arguments);
  if (file.toLowerCase() !== config.ssh.toLowerCase()) throw new Error('wrong terminal ssh executable');
  calls.push({ file, args });
  return basePtySpawn.call(this, file, ['-F', config.sshConfig, ...args], options);
};

let server, devices;
class FakeServer {
  constructor() { server = this; this.window = null; this.port = 0; }
  onStatus() {} connection() { return { baseUrl: 'http://127.0.0.1:1', token: 'stub' }; }
  deviceStatus() { return { state: 'ready', capabilities: [] }; }
  async prepare() {} stop() {} broadcast() {}
  launch() { this.ensureWindow(); }
  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return;
    this.window = new BrowserWindow({ show: false, webPreferences: { preload: PRELOAD, contextIsolation: true,
      nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    this.window.loadFile(config.page);
  }
}
class FakeHub {
  constructor(options) { devices = options.devices; }
  keepAlive() { return true; }
  get() { return {}; }
  set() {} retry() {} destroy() {}
}
class FakeBrowser { show() {} hide() {} setBounds() {} destroy() {} }
class Inert { cancelCompression() {} syncForLaunch() {} changed() {} remove() {} destroy() {} }
function fakeBuildMenu() { return null; }
fakeBuildMenu.requestRestart = async () => {};
const fakes = new Map([['./AppLoginItem', class { sync() {} read() {} set() {} }], ['./AvatarImageConverter', Inert], ['./BrowserController', FakeBrowser],
  ['./buildMenu', fakeBuildMenu], ['./ClaudeCompressor', Inert], ['./ClaudeExecutable', Inert],
  ['./HubService', FakeHub], ['./ImportService', Inert], ['./KimiCuInstaller', Inert],
  ['./PhoneServe', Inert], ['./ProfileService', Inert], ['./RemotePhoneDoor', Inert],
  ['./ServerProcess', FakeServer], ['./TailscalePeers', Inert]]);
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && parent.filename === INDEX && fakes.has(request)) return fakes.get(request);
  return load.call(this, request, parent, isMain);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, name, limit = 35000) {
  const until = Date.now() + limit;
  while (Date.now() < until) { const value = await fn(); if (value) return value; await sleep(100); }
  throw new Error(`timed out: ${name}`);
}
async function readPort(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let output = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('timeout')));
    socket.once('connect', () => progress('forward-socket-connect', `port=${port} written=0`));
    socket.on('data', chunk => { output += chunk.toString(); progress('forward-socket-read', `port=${port} bytes=${chunk.length}`); });
    socket.once('end', () => { progress('forward-socket-end', `port=${port} bytes=${Buffer.byteLength(output)}`); resolve(output); });
    socket.once('error', error => { progress('forward-socket-error', `port=${port} code=${error.code}`); reject(error); });
  });
}
function powershellJson(script) {
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = childProcess.execFileSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const value = JSON.parse(output.trim() || '[]');
  return Array.isArray(value) ? value : [value];
}
function probePort(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    let settled = false;
    const finish = result => { if (settled) return; settled = true; socket.destroy(); resolve(result); };
    socket.setTimeout(3000, () => finish({ connected: false, code: 'ETIMEDOUT', message: 'probe timed out after 3000ms' }));
    socket.once('connect', () => finish({ connected: true }));
    socket.once('error', error => finish({ connected: false, code: error.code, message: error.message }));
    socket.once('close', () => finish({ connected: false, code: 'ECLOSED', message: 'socket closed without settling' }));
  });
}
async function diagnoseForward(direction, port, error) {
  const forward = [...sshChildren].reverse().find(entry => entry.args.includes('-N') && entry.args.includes(`-${direction}`));
  const diagnosis = { direction, port, failure: { code: error.code, message: error.message },
    ssh: forward ? { pid: forward.pid, alive: forward.exitCode === null && forward.signalCode === null,
      exitCode: forward.exitCode, signalCode: forward.signalCode, tail: forward.output.slice(-600) } : null,
    listening: null, retries: [] };
  try {
    diagnosis.listening = powershellJson(`ConvertTo-Json -InputObject @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess) -Compress`);
  } catch (failure) {
    diagnosis.listening = { error: failure.message.slice(0, 300) };
  }
  for (const delay of [100, 900]) { await sleep(delay); diagnosis.retries.push({ afterMs: delay, ...await probePort(port) }); }
  diagnosis.verdict = !diagnosis.ssh ? 'no-forward-ssh'
    : diagnosis.ssh.alive ? (Array.isArray(diagnosis.listening) && diagnosis.listening.length ? 'ssh-alive-port-bound' : 'ssh-alive-nothing-listening')
      : 'forward-ssh-exited';
  diagnostics.push(`FORWARD_DIAGNOSIS ${JSON.stringify(diagnosis)}\n`);
  return diagnosis;
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function parent(action) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(config.controlPort, '127.0.0.1');
    let response = '';
    socket.once('connect', () => { progress(`control-${action}`, 'sent'); socket.write(action + '\n'); });
    socket.on('data', chunk => {
      response += chunk.toString();
      if (!response.includes('\n')) return;
      progress(`control-${action}`, `received-${response.trim()}`);
      socket.end();
      if (response.trim() === 'ok') resolve();
      else reject(new Error(`fixture ${action} failed`));
    });
    socket.once('error', reject);
  });
}
function assert(value, message) { if (!value) throw new Error(message); }
app.setPath('home', config.home);
fs.mkdirSync(config.appData, { recursive: true });
app.setPath('appData', config.appData);
const report = { home: app.getPath('home'), appData: app.getPath('appData') };
const progressFile = path.join(process.env.CHECK_RESULT_DIR || config.root, 'mou792-driver-progress.jsonl');
function progress(stage, state) { fs.appendFileSync(progressFile, JSON.stringify({ time: new Date().toISOString(), stage, state }) + '\n'); }
async function step(stage, action) {
  progress(stage, 'start');
  try { const result = await action(); progress(stage, 'done'); return result; }
  catch (error) { progress(stage, 'failed'); throw error; }
}

async function main() {
  progress('main', 'start');
  require(INDEX);
  report.userData = app.getPath('userData');
  assert(report.appData === config.appData && report.userData === path.join(config.appData, 'mousecrew-desktop'), 'incorrect app data isolation');
  await step('app-ready', () => app.whenReady());
  await step('window-ready', () => waitFor(() => server?.window && !server.window.isDestroyed() && !server.window.webContents.isLoading(), 'app window'));
  const win = server.window;
  const js = source => win.webContents.executeJavaScript(source, true);
  const invoke = async (method, ...args) => {
    const reply = await js(`window.mousecrew.${method}(...${JSON.stringify(args)})`);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.message}`);
    return reply.value;
  };
  const added = await step('add-device', () => invoke('addDevice', { sshTarget: 'mouse792' }));
  const connection = devices.hubSsh(added.id);
  await step('device-ready', async () => {
    try { await waitFor(() => connection.device().state === 'ready', 'device ready'); }
    catch (error) {
      const device = connection.device();
      report.deviceState = device;
      report.lastSsh = sshChildren.slice(-3).map(entry => ({ pid: entry.pid, args: entry.args.join(' '), exitCode: entry.exitCode, signalCode: entry.signalCode, tail: entry.output.slice(-1200) }));
      throw new Error(`${error.message}: device ${JSON.stringify(device)} · ssh ${JSON.stringify(report.lastSsh)} · tail ${JSON.stringify(mainLog.slice(-40))}`);
    }
  });
  const file = path.join(config.root, "remote file ' $(literal) `test`;value.txt");
  const unixFile = '/' + file[0].toLowerCase() + file.slice(2).replaceAll('\\', '/');
  const data = `中文\r\n${config.marker}`;
  await step('write-file', () => connection.writeFile(unixFile, data));
  await step('read-file', async () => {
    assert(fs.readFileSync(file, 'utf8') === data, 'stdin bytes differ');
    assert(await connection.readFile(unixFile) === data, 'remote file read differs');
  });
  progress('occupied-port', 'start');
  const occupied = net.createServer();
  await step('occupied-listen', () => new Promise((resolve, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', resolve)));
  try {
    const firstCall = calls.length;
    let failure;
    const address = occupied.address();
    const duplicate = net.createServer();
    const secondBind = await step('occupied-second-bind', () => new Promise(resolve => {
      duplicate.once('error', error => resolve(error.code));
      duplicate.listen(address.port, address.address, () => duplicate.close(() => resolve('listening')));
    }));
    await step('occupied-open-forward', async () => {
      try { await connection.openForward('L', address.port, config.echoPort); } catch (error) { failure = error; }
    });
    const script = `ConvertTo-Json -InputObject @(Get-NetTCPConnection -LocalPort ${address.port} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess) -Compress`;
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const listeners = await step('occupied-listeners', () => childProcess.execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 15000 }));
    const call = calls.slice(firstCall).find(entry => entry.args.includes('-L'));
    const forwardIndex = call?.args.indexOf('-L');
    report.occupied = { address: address.address, port: address.port, secondBind,
      forwardArgs: forwardIndex >= 0 ? call.args.slice(forwardIndex, forwardIndex + 2) : null, listeners: JSON.parse(listeners),
      failure: failure && { name: failure.name, message: failure.message, code: failure.code, stack: failure.stack } };
    assert(failure?.code === 'tunnel_failed', 'occupied port did not return tunnel_failed');
    assert(!call, 'occupied port started an SSH forward');
  } finally { await step('occupied-close', () => new Promise(resolve => occupied.close(resolve))); }
  progress('occupied-port', 'done');
  for (const direction of ['L', 'R']) {
    await step(`echo-${direction}`, () => parent('ECHO ' + direction));
    const port = await step(`free-port-${direction}`, freePort);
    const forward = await step(`open-forward-${direction}`, () => connection.openForward(direction, port, config.echoPort));
    await step(`read-forward-${direction}`, async () => {
      try { assert(await readPort(port) === config.marker, `${direction} did not forward`); }
      catch (error) {
        let diagnosis;
        try { diagnosis = await diagnoseForward(direction, port, error); } catch (failure) { diagnosis = { direction, port, diagnosisError: failure.message }; }
        report.forwards = { ...(report.forwards || {}), [direction]: diagnosis };
        throw new Error(`read-forward-${direction}: ${error.message}; diagnosis ${JSON.stringify(diagnosis)}`);
      }
    });
    await step(`close-forward-${direction}`, () => connection.closeForward(forward));
    await step(`verify-closed-${direction}`, async () => {
      let rejected = false;
      try { await readPort(port); } catch { rejected = true; }
      assert(rejected, `${direction} still forwards after close`);
    });
  }
  await step('terminal-subscribe', () => js(`window.sshEvents=[]; window.stopSshEvents=window.mousecrew.onTerminalEvent(event=>window.sshEvents.push(event)); true;`));
  const opened = await step('terminal-open', () => invoke('openTerminal', { deviceId: added.id, cols: 80, rows: 24 }));
  await step('terminal-resize', () => invoke('resizeTerminal', opened.id, 100, 30));
  await step('terminal-write', () => invoke('writeTerminal', opened.id, `printf '%s%s\\n' '${config.marker.slice(0, 18)}' '${config.marker.slice(18)}'\r`));
  await step('terminal-output', () => waitFor(() => js(`window.sshEvents.filter(x=>x.type==='data').map(x=>x.data).join('').includes(${JSON.stringify(config.marker)})`), 'terminal output'));
  await step('terminal-close', () => invoke('closeTerminal', opened.id));
  await step('stop-sshd', () => parent('STOP'));
  await step('disconnect', () => waitFor(() => connection.device().state === 'offline', 'disconnect'));
  await step('start-sshd', () => parent('START'));
  await step('reconnect', () => waitFor(() => connection.device().state === 'ready', 'automatic reconnect', 60000));
  const second = await step('terminal-reopen', () => invoke('openTerminal', { deviceId: added.id, cols: 80, rows: 24 }));
  await step('disable-device', () => invoke('setDeviceEnabled', added.id, false));
  await step('terminal-exit-on-disable', () => waitFor(() => js(`window.sshEvents.some(x=>x.type==='exit'&&x.id===${JSON.stringify(second.id)})`), 'terminal closed on disable'));
  assert(connection.processes.size === 0, 'SSH children survived disable');
  assert(calls.length > 0 && calls.every(call => call.file.toLowerCase() === config.ssh.toLowerCase()
    && !call.args.includes('-O') && call.args.includes('--')), 'wrong SSH arguments');
  report.registry = JSON.parse(fs.readFileSync(path.join(report.userData, 'devices.json'), 'utf8'));
  report.calls = calls.length;
  report.sshExecutables = [...new Set(calls.map(call => call.file))];
  report.typed = true;
  report.resized = true;
  report.remaining = connection.processes.size;
  report.diagnostics = diagnostics.join('');
  progress('main', 'done');
}
main().then(() => {
  console.log('SSH_DRIVER_REPORT ' + JSON.stringify(report));
  app.quit();
}).catch(error => {
  console.error(error.stack);
  console.log('SSH_DRIVER_REPORT ' + JSON.stringify({ ...report, error: error.message, diagnostics: diagnostics.join('') }));
  app.quit();
  process.exitCode = 1;
});
