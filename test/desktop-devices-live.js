const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { app, ipcMain } = require('electron');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');
const SshConnection = require('../desktop/main/SshConnection');
const TerminalService = require('../desktop/main/TerminalService');
const createMainWindow = require('../desktop/main/createMainWindow');

const ROOT = path.join(__dirname, '..');
const SERVER_CLI = path.join(ROOT, 'bin', 'mousecrew-server.js');

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..'
    && !path.isAbsolute(relative));
}

function configureElectronPaths() {
  const callerHome = process.env.HOME;
  if (!callerHome) throw new Error('现场必须由调用方提供临时 HOME');
  const requestedRoot = path.resolve(callerHome);
  if (fs.lstatSync(requestedRoot).isSymbolicLink()) {
    throw new Error('现场拒绝使用软链 HOME');
  }
  const root = fs.realpathSync(requestedRoot);
  const systemHome = fs.realpathSync(os.userInfo().homedir);
  if (root === systemHome) throw new Error('现场拒绝使用系统账户 HOME');
  const requested = {
    home: path.join(root, 'electron-home'),
    userData: path.join(root, 'app-user-data'),
    sessionData: path.join(root, 'electron-session-data'),
  };
  for (const directory of Object.values(requested)) {
    fs.mkdirSync(directory, { recursive: true });
    if (!inside(root, fs.realpathSync(directory))) {
      throw new Error(`现场路径越出调用方临时 HOME：${directory}`);
    }
  }
  for (const [name, directory] of Object.entries(requested)) app.setPath(name, directory);
  const actual = Object.fromEntries(Object.keys(requested).map(name => [name, app.getPath(name)]));
  for (const [name, directory] of Object.entries(actual)) {
    const canonical = fs.realpathSync(directory);
    if (!inside(root, canonical) || canonical !== fs.realpathSync(requested[name])) {
      throw new Error(`Electron ${name} 没有落在调用方临时 HOME`);
    }
  }
  return { root, ...actual };
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await delay(25);
  }
}

function processCount(marker) {
  const result = spawnSync('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' });
  return result.stdout.split('\n').filter(line => line.includes(marker)).length;
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}

function closeServer(server) {
  return new Promise(resolve => server.close(resolve));
}

class LiveConnection extends SshConnection {
  constructor(options) {
    super({ ...options, retryBaseMs: 200, monitorMs: 200 });
  }
}

async function run(electronPaths) {
  const home = electronPaths.root;
  const node = process.env.MOU150_NODE;
  const systemPath = process.env.MOU150_SYSTEM_PATH;
  if (!home || !node || !systemPath) throw new Error('现场必须由调用方提供临时 HOME、Node 和系统 PATH');
  const remoteHome = path.join(home, 'remote-home');
  const userData = electronPaths.userData;
  const dataDir = path.join(remoteHome, '.config', 'mousecrew');
  const fakeBin = path.join(__dirname, 'fake-ssh-bin');
  const remoteBin = path.join(home, 'remote-bin');
  const callsFile = path.join(home, 'fake-ssh-calls.jsonl');
  const systemCallsFile = path.join(home, 'fake-systemctl-calls.txt');
  const restartStartedFile = path.join(home, 'fake-restart-started');
  const restartReleaseFile = path.join(home, 'fake-restart-release');
  const pwned = path.join(home, 'pwned');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(remoteBin, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(remoteBin, 'systemctl'), `#!${node}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(systemCallsFile)}, args.join(' ') + '\\n');
if (args[1] === 'show') process.stdout.write('LoadState=loaded\\n');
if (args[1] === 'restart') {
  fs.writeFileSync(${JSON.stringify(restartStartedFile)}, 'started');
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(restartReleaseFile)})) return;
    clearInterval(timer);
  }, 10);
}
`);
  fs.writeFileSync(path.join(remoteBin, 'journalctl'), `#!${node}
process.stdout.write('2026-10-14T22:30:00+08:00 fake service first\\n2026-10-14T22:30:01+08:00 fake service second\\n');
`);
  fs.chmodSync(path.join(remoteBin, 'systemctl'), 0o755);
  fs.chmodSync(path.join(remoteBin, 'journalctl'), 0o755);
  fs.writeFileSync(path.join(dataDir, 'config.json'), `${JSON.stringify({
    host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'),
  }, null, 2)}\n`);
  const liveAgentId = `mou150-firefly-${process.pid}`;
  fs.writeFileSync(path.join(dataDir, 'agents.json'), `${JSON.stringify({
    workspaces: [],
    agents: [{
      id: liveAgentId,
      displayName: liveAgentId,
      aliases: [],
      transport: 'remote',
      repos: [],
      canMerge: false,
      selfManaged: true,
    }],
  }, null, 2)}\n`);
  process.env.PATH = `${fakeBin}:${systemPath}`;
  process.env.FAKE_SSH_REMOTE_HOME = remoteHome;
  process.env.FAKE_SSH_REMOTE_PATH = `${remoteBin}:${systemPath}`;
  process.env.FAKE_SSH_CALLS = callsFile;
  console.log(`Electron实际路径：home=${electronPaths.home}；userData=${electronPaths.userData}；sessionData=${electronPaths.sessionData}`);

  let backend = null;
  const startBackend = async () => {
    backend = spawn(node, [SERVER_CLI, 'run'], {
      cwd: ROOT,
      env: { HOME: remoteHome, PATH: systemPath, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    await waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8')).pid === backend.pid;
      } catch {
        return false;
      }
    }, '隔离后台启动');
  };
  const stopBackend = async () => {
    if (!backend || backend.exitCode !== null) return;
    const closed = new Promise(resolve => backend.once('close', resolve));
    backend.kill('SIGTERM');
    await closed;
  };

  await startBackend();
  const contents = new EventEmitter();
  contents.mainFrame = {};
  contents.isDestroyed = () => false;
  const window = new EventEmitter();
  window.webContents = contents;
  window.isDestroyed = () => false;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  let activeWindow = window;
  const localServer = {
    connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'local-live-token' }),
    deviceStatus: () => ({ state: 'ready', detail: null, version: 'live', capabilities: ['files', 'standalone-tools'] }),
    onStatus: () => () => {},
  };
  const tables = [];
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(userData, 'devices.json') }),
    server: localServer,
    mainWindow: () => activeWindow,
    sendEvent: devices => tables.push(devices),
    restartLocal: async () => {},
    Connection: LiveConnection,
  });
  const terminalOutput = new Map();
  const terminals = new TerminalService({
    mainWindow: () => activeWindow,
    homeDir: electronPaths.home,
    env: process.env,
    remoteTerminal: (terminalEvent, deviceId, cwd) => (
      service.terminalConnection(terminalEvent, deviceId, cwd)
    ),
    sendEvent: (terminalEvent) => {
      const state = terminalOutput.get(terminalEvent.id) || { text: '', exits: [] };
      terminalOutput.set(terminalEvent.id, state);
      if (terminalEvent.type === 'data') state.text += terminalEvent.data;
      else state.exits.push(terminalEvent);
      if (typeof activeWindow?.webContents?.send === 'function') {
        activeWindow.webContents.send('terminal:event', terminalEvent);
      }
    },
  });
  const terminalCommand = (id, command) => terminals.write(event, id, `${command}\r`);
  const terminalState = id => terminalOutput.get(id) || { text: '', exits: [] };

  const browserPopout = { openOptions: () => ({ action: 'deny' }), closeNow() {} };
  let recoveryWindow = null;
  let recoveryPage = null;
  const recoveryChannels = [];
  try {
    const added = service.addDevice(event, { sshTarget: 'fake-device', name: '隔离小机' });
    await waitFor(() => service.listDevices(event).find(device => device.id === added.id)?.state === 'ready', '远程设备 ready');
    const stages = [];
    for (const table of tables) {
      const stage = table.find(device => device.id === added.id)?.stage;
      if (stage && stages.at(-1) !== stage) stages.push(stage);
    }
    const ready = service.listDevices(event).find(device => device.id === added.id);
    if (JSON.stringify(ready).includes('token')) throw new Error('Device 事件泄露了令牌');
    console.log(`阶段：${stages.join(' → ')}`);
    console.log(`就绪设备：${JSON.stringify(ready)}`);

    const firstConnection = service.connection(event, added.id);
    const status = await fetch(`${firstConnection.baseUrl}/api/agents/status`, {
      headers: { Authorization: `Bearer ${firstConnection.token}` },
    });
    const statusBody = await status.json();
    if (status.status !== 200 || statusBody[liveAgentId]?.id !== liveAgentId
        || statusBody[liveAgentId]?.transport !== 'remote') {
      throw new Error('隔离后台没有返回现场专用小机身份');
    }
    console.log(`隔离后台身份：HTTP ${status.status}；${liveAgentId}=${statusBody[liveAgentId].state}`);

    const remote = service.connections.get(added.id);
    remote.master.kill('SIGTERM');
    await waitFor(() => tables.some(table => table.find(device => (
      device.id === added.id && device.state === 'offline' && device.reason === 'dropped'
    ))), '掉线事件');
    await waitFor(() => service.listDevices(event).find(device => device.id === added.id)?.state === 'ready', '自动重连');
    const secondConnection = service.connection(event, added.id);
    console.log(`掉线重连：offline/dropped → ready；端口 ${new URL(firstConnection.baseUrl).port} → ${new URL(secondConnection.baseUrl).port}`);

    const remoteWorkspace = path.join(remoteHome, 'terminal space');
    const uniqueFile = `mou163-only-here-${process.pid}`;
    fs.mkdirSync(remoteWorkspace, { recursive: true });
    fs.writeFileSync(path.join(remoteWorkspace, uniqueFile), 'only here');
    const firstTerminal = terminals.open(event, {
      deviceId: added.id, cols: 80, rows: 24,
    });
    terminalCommand(firstTerminal.id, "stty -echo; printf 'HOME_%s\\n' BEGIN; pwd; printf 'HOME_%s\\n' END");
    await waitFor(() => terminalState(firstTerminal.id).text.includes('HOME_END'), '远程终端从家目录打开');
    const homeOutput = terminalState(firstTerminal.id).text.split('HOME_BEGIN').at(-1).split('HOME_END')[0].trim();
    if (fs.realpathSync(homeOutput) !== fs.realpathSync(remoteHome)) throw new Error('远程终端没有从家目录打开');
    console.log('远程终端家目录已核对：' + homeOutput);
    terminalCommand(firstTerminal.id, `cd ${JSON.stringify(remoteWorkspace)}; printf 'MOU163_BEGIN\\n'; pwd; printf 'SHELL=%s\\n' "$0"; test -f '${uniqueFile}' && printf 'UNIQUE=yes\\n'; printf 'MOU163_END\\n'`);
    await waitFor(() => terminalState(firstTerminal.id).text.includes('MOU163_END'), '远程终端 cwd 与登录 shell');
    terminals.resize(event, firstTerminal.id, 100, 30);
    terminalCommand(firstTerminal.id, "printf 'SIZE_BEGIN '; stty size; printf 'SIZE_END\\n'");
    await waitFor(() => terminalState(firstTerminal.id).text.includes('SIZE_END'), '远程终端 resize');
    console.log(`远程终端首次打开：deviceId=${firstTerminal.deviceId}；cwd=${firstTerminal.cwd}`);
    console.log(terminalState(firstTerminal.id).text.trim());

    await stopBackend();
    await waitFor(() => service.listDevices(event).find(device => device.id === added.id)?.state === 'backend_down', '后台停止');
    console.log(`后台停止：${service.listDevices(event).find(device => device.id === added.id).reason}`);
    terminalCommand(firstTerminal.id, "printf 'BACKEND_DOWN_STILL_OPEN\\n'");
    await waitFor(() => terminalState(firstTerminal.id).text.includes('BACKEND_DOWN_STILL_OPEN'), '后台断开后终端仍能输入');
    console.log('后台停止：既有终端仍可输入');

    const deviceHandler = action => async (...args) => {
      try {
        return { ok: true, value: await action(...args) };
      } catch (error) {
        return { ok: false, error: { code: error?.code || 'device_offline', message: error.message } };
      }
    };
    const terminalHandler = action => async (...args) => {
      try {
        return { ok: true, value: await action(...args) };
      } catch (error) {
        return { ok: false, error: { code: error?.code || 'terminal_error', message: error.message } };
      }
    };
    const handlers = new Map([
      ['devices:restart-backend', deviceHandler((ipcEvent, id) => service.restartBackend(ipcEvent, id))],
      ['devices:backend-tail', deviceHandler((ipcEvent, id) => service.backendTail(ipcEvent, id))],
      ['terminal:open', terminalHandler((ipcEvent, args) => terminals.open(ipcEvent, args))],
      ['terminal:write', terminalHandler((ipcEvent, id, data) => terminals.write(ipcEvent, id, data))],
      ['terminal:close', terminalHandler((ipcEvent, id) => terminals.close(ipcEvent, id))],
    ]);
    for (const [channel, handler] of handlers) {
      ipcMain.handle(channel, handler);
      recoveryChannels.push(channel);
    }
    recoveryPage = http.createServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><title>Backend recovery preload probe</title>');
    });
    await listen(recoveryPage);
    process.env.MOUSECREW_RENDERER_URL = `http://127.0.0.1:${recoveryPage.address().port}`;
    await new Promise(resolve => {
      recoveryWindow = createMainWindow({ port: 1, onLoaded: resolve, onClosed() {}, beforeReload() {}, isStopping: () => false, browserPopout });
      activeWindow = recoveryWindow;
    });
    delete process.env.MOUSECREW_RENDERER_URL;

    const recoveryOpened = await recoveryWindow.webContents.executeJavaScript(
      `window.mousecrew.openTerminal(${JSON.stringify({ deviceId: added.id, cols: 80, rows: 24 })})`,
    );
    if (!recoveryOpened.ok) throw new Error(`preload 终端打开失败：${JSON.stringify(recoveryOpened.error)}`);
    const recoveryTerminal = recoveryOpened.value;
    const recoveryWritten = await recoveryWindow.webContents.executeJavaScript(
      `window.mousecrew.writeTerminal(${JSON.stringify(recoveryTerminal.id)}, ${JSON.stringify("stty -echo; printf 'MOU170_PWD_%s\\n' BEGIN; pwd; printf 'MOU170_PWD_%s\\n' END\r")})`,
    );
    if (!recoveryWritten.ok) throw new Error(`preload 终端输入失败：${JSON.stringify(recoveryWritten.error)}`);
    await waitFor(() => terminalState(recoveryTerminal.id).text.includes('MOU170_PWD_END'), 'preload 终端 pwd');
    console.log(`preload终端：deviceId=${recoveryTerminal.deviceId}；cwd=${JSON.stringify(recoveryTerminal.cwd)}`);
    console.log(terminalState(recoveryTerminal.id).text.trim());

    fs.rmSync(path.join(dataDir, 'auth.json'), { force: true });
    const tablesBeforeRestart = tables.length;
    const restarting = recoveryWindow.webContents.executeJavaScript(
      `window.mousecrew.restartBackend(${JSON.stringify(added.id)})`,
    );
    await waitFor(() => fs.existsSync(restartStartedFile), '假 systemctl restart 被调用');
    await startBackend();
    fs.writeFileSync(restartReleaseFile, 'release');
    const restartResult = await restarting;
    await waitFor(() => service.connections.get(added.id)?.device().state === 'ready', '重启后立即重探');
    const restartStages = [];
    for (const table of tables.slice(tablesBeforeRestart)) {
      const device = table.find(item => item.id === added.id);
      const state = device?.stage || device?.state;
      if (state && restartStages.at(-1) !== state) restartStages.push(state);
    }
    const systemCalls = fs.readFileSync(systemCallsFile, 'utf8').trim().split('\n');
    console.log(`preload重启：${JSON.stringify(restartResult)}；systemctl=${systemCalls.slice(0, 3).join(' → ')}`);
    console.log(`重探阶段：${restartStages.join(' → ')}`);

    const runtime = JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'));
    fs.writeFileSync(runtime.logFile, '{"probe":"first"}\n{"probe":"second"}\n');
    const tail = await recoveryWindow.webContents.executeJavaScript(
      `window.mousecrew.backendTail(${JSON.stringify(added.id)})`,
    );
    console.log(`preload尾日志：${JSON.stringify(tail)}`);
    await recoveryWindow.webContents.executeJavaScript(
      `window.mousecrew.closeTerminal(${JSON.stringify(recoveryTerminal.id)})`,
    );
    recoveryWindow.close();
    recoveryWindow = null;
    activeWindow = window;
    for (const channel of recoveryChannels.splice(0)) ipcMain.removeHandler(channel);
    await closeServer(recoveryPage);
    recoveryPage = null;
    console.log('后台恢复：ready');

    await terminals.close(event, firstTerminal.id);
    console.log(`主动关闭：exit事件=${terminalState(firstTerminal.id).exits.length}`);
    const secondTerminal = terminals.open(event, {
      deviceId: added.id, cols: 80, rows: 24,
    });
    terminalCommand(secondTerminal.id, "printf 'SECOND_READY\\n'");
    await waitFor(() => terminalState(secondTerminal.id).text.includes('SECOND_READY'), '第二个远程终端 ready');
    const tablesBeforeTerminalDrop = tables.length;
    service.connections.get(added.id).master.kill('SIGTERM');
    await waitFor(() => terminalState(secondTerminal.id).exits.length === 1, '主连接掉线后的终端结束事件');
    await waitFor(() => tables.slice(tablesBeforeTerminalDrop).some(table => table.find(device => (
      device.id === added.id && device.state === 'offline' && device.reason === 'dropped'
    ))), '终端期间主连接掉线事件');
    await waitFor(() => service.listDevices(event).find(device => device.id === added.id)?.state === 'ready', '终端掉线后的自动重连');
    console.log(`主连接掉线：第二个终端 exit事件=${terminalState(secondTerminal.id).exits.length}；设备自动重连=ready`);
    const thirdTerminal = terminals.open(event, {
      deviceId: added.id, cols: 80, rows: 24,
    });
    terminalCommand(thirdTerminal.id, "printf 'THIRD_READY\\n'");
    await waitFor(() => terminalState(thirdTerminal.id).text.includes('THIRD_READY'), '重连后的新终端 ready');

    for (const [target, reason] of [
      ['needs-key', 'needs_key'], ['unknown-host', 'unknown_host'],
      ['unresolved', 'unresolved'], ['unreachable', 'unreachable'],
    ]) {
      const failed = service.addDevice(event, { sshTarget: target, name: target });
      await waitFor(() => service.listDevices(event).find(device => device.id === failed.id)?.reason === reason, reason);
      const snapshot = service.listDevices(event).find(device => device.id === failed.id);
      console.log(`错误分类：${target} → ${snapshot.state}/${snapshot.reason}（${snapshot.detail}）`);
      await service.removeDevice(event, failed.id);
    }

    const callsBefore = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    let proxyCode = null;
    try {
      service.addDevice(event, { sshTarget: `-oProxyCommand=touch ${pwned}` });
    } catch (error) {
      proxyCode = error.code;
    }
    const callsAfter = fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).length;
    console.log(`ProxyCommand：${proxyCode}；假 ssh 新调用 ${callsAfter - callsBefore}；pwned=${fs.existsSync(pwned)}`);

    await service.setDeviceEnabled(event, added.id, false);
    await waitFor(() => terminalState(thirdTerminal.id).exits.length === 1, '断开设备后的终端结束事件');
    console.log(`菜单断开：第三个终端 exit事件=${terminalState(thirdTerminal.id).exits.length}`);
    await waitFor(() => processCount(path.join('test', 'fake-ssh-bin', 'ssh')) === 0, '假 ssh 全部退出');
    const socketEntries = fs.readdirSync(service.socketRoot).length;
    console.log(`断开收尾：假 ssh 进程 ${processCount(path.join('test', 'fake-ssh-bin', 'ssh'))}；套接字目录 ${socketEntries} 项`);

    const web = (cors = false, requests = null) => http.createServer((request, response) => {
      requests?.push({ method: request.method, url: request.url, authorization: request.headers.authorization || null });
      if (cors) response.setHeader('Access-Control-Allow-Origin', '*');
      response.end('ok');
    });
    const first = web(true);
    const second = web(true);
    const apiRequests = [];
    const api = web(false, apiRequests);
    const page = http.createServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><title>CSP probe</title>');
    });
    await Promise.all([listen(first), listen(second), listen(api), listen(page)]);
    const probeIpc = new Map([
      ['browser:get-state', () => ({ visible: false, url: null, canGoBack: false })],
      ['browser:hide', () => undefined],
      ['profile:get', () => ({ name: '', avatarUrl: null })],
      ['devices:list', () => ({ ok: true, value: [] })],
      ['connection', () => ({
        ok: false, error: { code: 'live_probe', message: '现场只验证页面网络策略' },
      })],
    ]);
    for (const [channel, handler] of probeIpc) ipcMain.handle(channel, handler);
    delete process.env.MOUSECREW_RENDERER_URL;
    let productionWindow;
    await new Promise(resolve => {
      productionWindow = createMainWindow({
        browserPopout, beforeReload() {}, isStopping: () => false,
        port: first.address().port,
        onLoaded: resolve,
        onClosed() {},
      });
    });
    const productionUrls = [
      `http://127.0.0.1:${first.address().port}`,
      `http://127.0.0.1:${second.address().port}`,
      `http://localhost:${first.address().port}`,
    ];
    const production = await productionWindow.webContents.executeJavaScript(`Promise.allSettled(${JSON.stringify(productionUrls)}.map(url => fetch(url).then(response => response.text())))`);
    if (production[0].status !== 'fulfilled' || production[1].status !== 'fulfilled'
        || production[2].status !== 'rejected') throw new Error('生产 CSP 现场结果不符合合同');
    console.log(`生产CSP：127双端口=${production[0].status}/${production[1].status}；localhost=${production[2].status}`);
    productionWindow.close();

    process.env.MOUSECREW_RENDERER_URL = `http://127.0.0.1:${page.address().port}`;
    let developmentWindow;
    await new Promise(resolve => {
      developmentWindow = createMainWindow({
        browserPopout, beforeReload() {}, isStopping: () => false,
        port: api.address().port,
        onLoaded: resolve,
        onClosed() {},
      });
    });
    const developmentUrls = [
      `http://127.0.0.1:${api.address().port}/api/probe`,
      `http://localhost:${api.address().port}/api/probe`,
    ];
    const development = await developmentWindow.webContents.executeJavaScript(`Promise.allSettled(${JSON.stringify(developmentUrls)}.map(url => fetch(url, { headers: { Authorization: 'Bearer live-probe' } }).then(response => response.text())))`);
    if (development[0].status !== 'fulfilled' || development[1].status !== 'rejected'
        || !apiRequests.some(request => request.method === 'OPTIONS' && request.url === '/api/probe')
        || !apiRequests.some(request => request.method === 'GET' && request.url === '/api/probe'
          && request.authorization === 'Bearer live-probe')) {
      throw new Error('开发 CORS 现场结果不符合合同');
    }
    console.log(`开发CORS：/api/鉴权预检+GET=${development[0].status}；localhost=${development[1].status}；目标服务自带CORS=false`);
    developmentWindow.close();
    delete process.env.MOUSECREW_RENDERER_URL;
    for (const channel of probeIpc.keys()) ipcMain.removeHandler(channel);
    await Promise.all([closeServer(first), closeServer(second), closeServer(api), closeServer(page)]);
  } finally {
    if (recoveryWindow && !recoveryWindow.isDestroyed()) recoveryWindow.close();
    activeWindow = window;
    for (const channel of recoveryChannels.splice(0)) ipcMain.removeHandler(channel);
    if (recoveryPage?.listening) await closeServer(recoveryPage);
    delete process.env.MOUSECREW_RENDERER_URL;
    await terminals.destroy();
    await service.destroy();
    await stopBackend();
    console.log(`退出收尾：假 ssh 进程 ${processCount(path.join('test', 'fake-ssh-bin', 'ssh'))}；套接字根存在=${fs.existsSync(service.socketRoot)}`);
  }
}

let electronPaths;
try {
  electronPaths = configureElectronPaths();
} catch (error) {
  console.error(error.message);
  app.exit(1);
}
if (electronPaths) {
  app.on('window-all-closed', () => {});
  app.whenReady().then(() => run(electronPaths)).then(() => app.quit(), error => {
    console.error(error.message);
    app.exit(1);
  });
}
