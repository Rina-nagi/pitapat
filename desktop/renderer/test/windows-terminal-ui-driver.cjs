'use strict';

const path = require('node:path');
const Module = require('node:module');
const { execFile } = require('node:child_process');
const { app, BrowserWindow, ipcMain } = require('electron');
const config = JSON.parse(process.argv[2]);
const INDEX = path.join(__dirname, '..', '..', 'main', 'index.js');
const PRELOAD = path.join(__dirname, '..', '..', 'preload', 'index.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stage = name => console.error(`STAGE ${new Date().toISOString()} ${name}`);
const report = { home: config.home, userData: config.userData, errors: [] };
app.setPath('home', config.home); app.setPath('userData', config.userData);
report.home = app.getPath('home'); report.userData = app.getPath('userData');
let server;
class FakeServer {
  constructor() { server = this; this.window = null; this.port = 0; }
  onStatus() {} deviceStatus() { return { state: 'offline' }; } broadcast() {} connection() { return { baseUrl: 'http://127.0.0.1:1', token: 'stub' }; }
  async prepare() {} launch() { this.ensureWindow(); } stop() {} statuses() { return {}; } restart() {} waitUntilIdle() {} reloadWindow() {}
  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return;
    this.window = new BrowserWindow({ width: 1100, height: 900, show: false,
      webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
        additionalArguments: ['--mousecrew-style-nonce=terminal-fixture-style'] } });
    this.window.webContents.on('console-message', (_event, level, message, line, source) => console.error('RENDER_CONSOLE ' + JSON.stringify({ level, message, line, source })));
    this.window.webContents.on('render-process-gone', (_event, details) => console.error('RENDER_GONE ' + JSON.stringify(details)));
    this.window.loadFile(config.page);
    this.window.on('closed', () => { this.window = null; });
  }
}
class FakeHub { keepAlive() { return true; } get() { return { homeDeviceId: null }; } set() { return { ok: true }; } retry() {} destroy() {} }
class FakeBrowserController { show() {} hide() {} setBounds() {} destroy() {} attachWindow() {} detachWindow() {} }
class Inert { install() {} list() { return { state: 'ok', peers: [] }; } hubDevices() { return []; } status() {} enable() {} syncForLaunch() {} cancelCompression() {} destroy() {} stop() {} }
class FakeDeviceService extends Inert { setLinkService() {} setMemberKeyStore() {} }
function fakeBuildMenu() { return null; }
fakeBuildMenu.requestRestart = async () => {};
const fakes = new Map([['./AppLoginItem', class { sync() {} read() {} set() {} }], ['./AvatarImageConverter', Inert], ['./BrowserController', FakeBrowserController], ['./buildMenu', fakeBuildMenu],
  ['./ClaudeCompressor', Inert], ['./ClaudeExecutable', Inert], ['./DeviceLoginLink', Inert], ['./DeviceRegistry', Inert],
  ['./DeviceService', FakeDeviceService], ['./HubService', FakeHub], ['./ImportService', Inert], ['./KimiCuInstaller', Inert],
  ['./PhoneServe', Inert], ['./ProfileService', Inert], ['./ServerProcess', FakeServer], ['./TailscalePeers', Inert]]);
const handle = ipcMain.handle;
ipcMain.handle = function (channel, listener) {
  if (channel === 'terminal:open') return handle.call(this, channel, (event, ...args) => {
    stage('ipc-terminal-open ' + JSON.stringify(args));
    return listener(event, ...args);
  });
  return handle.call(this, channel, listener);
};
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && parent.filename === INDEX && request === './TerminalService') {
    const TerminalService = load.call(this, request, parent, isMain);
    return class TraceTerminalService extends TerminalService {
      open(...args) {
        stage('service-open-call');
        try {
          const result = super.open(...args);
          stage('service-open-return ' + JSON.stringify(result));
          return result;
        } catch (error) {
          stage('service-open-error ' + error.message);
          throw error;
        }
      }
    };
  }
  if (parent && parent.filename === INDEX && fakes.has(request)) return fakes.get(request);
  return load.call(this, request, parent, isMain);
};
const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
function marked() {
  const script = `$ErrorActionPreference='Stop'; $ids=@((Get-CimInstance Win32_Process) | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${config.marker}') -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { [int]$_.ProcessId }); ConvertTo-Json -InputObject $ids -Compress`;
  return new Promise((resolve, reject) => execFile(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 12000 }, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout.trim() || '[]'))));
}
async function wait(predicate, limit = 20000) {
  const end = Date.now() + limit;
  while (Date.now() < end) { if (await predicate()) return; await sleep(75); }
  throw new Error('condition timed out');
}
async function run() {
  await app.whenReady();
  stage('electron-ready');
  await wait(() => server?.window && !server.window.isDestroyed() && !server.window.webContents.isLoading());
  stage('window-loaded');
  const win = server.window;
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const js = code => win.webContents.executeJavaScript(code, true);
  const ready = expression => wait(() => js(expression));
  const frames = () => js(`new Promise(resolve=>{let count=0,done=false;const frame=()=>{if(done)return;count++;requestAnimationFrame(frame)};requestAnimationFrame(frame);setTimeout(()=>{done=true;resolve(count)},1000)})`);
  stage('frames-hidden ' + await frames());
  if (process.platform === 'win32') win.showInactive();
  stage('frames-visible ' + await frames());
  const click = async (selector, trace = false) => {
    await ready(`!!document.querySelector(${JSON.stringify(selector)})`);
    if (trace) stage('terminal-button-found');
    const geometry = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.scrollIntoView({block:'center'});const r=n.getBoundingClientRect();return{rect:{x:r.x,y:r.y,width:r.width,height:r.height},viewport:{width:innerWidth,height:innerHeight},point:{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)},text:(n.innerText||'').trim().slice(0,200),aria:n.getAttribute('aria-label')}})()`);
    const point = geometry.point;
    const inViewport = point.x >= 0 && point.y >= 0 && point.x < geometry.viewport.width && point.y < geometry.viewport.height;
    if (trace) {
      console.error('TERMINAL_GEOMETRY ' + JSON.stringify({ ...geometry, inViewport }));
      if (geometry.text !== '终端' && geometry.aria !== '终端') throw new Error('terminal button invalid: ' + JSON.stringify(geometry));
    }
    if (!inViewport) throw new Error('click outside viewport: ' + JSON.stringify(geometry));
    if (trace) await js(`(()=>{window.terminalFixture.clickEvents=[];for(const type of ['pointerdown','click'])document.addEventListener(type,e=>terminalFixture.clickEvents.push({type,tag:e.target.tagName,text:(e.target.innerText||'').slice(0,200),aria:e.target.getAttribute('aria-label')}),{capture:true})})()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    }
    if (trace) {
      stage('terminal-button-clicked');
      console.error('TERMINAL_CLICKS ' + JSON.stringify(await js('terminalFixture.clickEvents')));
    }
    await sleep(100);
  };
  const buffer = text => js(`(()=>{const b=terminalFixture.terminal?.buffer.active;if(!b)return false;let text='';for(let i=0;i<b.length;i++)text+=b.getLine(i).translateToString(true)+'\\n';return text.includes(${JSON.stringify(text)})})()`);
  const type = async text => {
    await js('terminalFixture.terminal.focus()');
    for (const character of text) win.webContents.sendInputEvent({ type: 'char', keyCode: character });
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  };
  const open = async () => {
    try {
      await click('.desktop:not([hidden]) .device-backend-actions button:last-child', true);
      await ready('!!terminalFixture.id && !!terminalFixture.terminal');
      stage('terminal-id-ready');
    } catch (error) {
      console.error('TERMINAL_PAGE ' + JSON.stringify(await js(`document.querySelector('.desktop:not([hidden]) .device-page')?.innerText || ''`)));
      console.error('TERMINAL_STATE ' + JSON.stringify(await js(`(()=>({fixture:{id:terminalFixture.id??null,cols:terminalFixture.terminal?.cols??null,rows:terminalFixture.terminal?.rows??null},shows:terminalFixture.shows,stores:terminalFixture.stores.map(store=>({tabs:[...store.tabs.values()].map(({key,status,started,id,cols,rows,error})=>({key,status,started,id,cols,rows,error}))}))}))()`)));
      throw error;
    }
  };
  await ready('document.querySelectorAll("[data-sidebar-device]").length===2');
  await click('[data-sidebar-device=local] [data-window=primary] .window-select');
  await click('.desktop:not([hidden]) .connection-trigger');
  await click('[data-connection-device=local] .connection-device-name');
  await ready('!!document.querySelector(".desktop:not([hidden])[data-device=local] .device-page")');
  stage('terminal-open-start');
  await open();
  await wait(() => buffer(`PROFILE_${config.marker}`), 30000);
  stage('shell-output');
  report.profileLoaded = true;
  const typed = `TYPED_${config.marker}`;
  stage('command-send');
  await type(`[Console]::WriteLine('${typed.slice(0, 8)}'+'${typed.slice(8)}')`);
  await wait(() => buffer(typed), 30000); stage('command-output'); report.typed = true;
  const chinese = `中文${config.marker}`;
  await js(`window.mousecrew.writeTerminal(terminalFixture.id,${JSON.stringify(`[Console]::WriteLine('中'+'文${config.marker}')\r`)})`);
  await wait(() => buffer(chinese), 20000); report.chinese = true;
  const before = await js('terminalFixture.terminal.cols');
  win.setSize(800, 700);
  await wait(async () => (await js('terminalFixture.terminal.cols')) !== before, 10000);
  const cols = await js('terminalFixture.terminal.cols');
  await wait(() => js(`terminalFixture.resize?.[1]===${cols}`), 10000);
  await type("[Console]::WriteLine('WIDTH'+'='+[Console]::WindowWidth)");
  await wait(() => buffer(`WIDTH=${cols}`), 10000);
  report.resized = true;
  const ping = config.ping.replace(/'/g, "''");
  await type(`& '${ping}' -t 127.0.0.1`);
  await wait(async () => (await marked()).length > 0);
  stage('terminal-close-start');
  await click('.desktop:not([hidden]) .terminal-close');
  await wait(async () => (await marked()).length === 0, 30000);
  stage('terminal-closed');
  report.remaining = await marked();
  await ready('!!document.querySelector(".desktop:not([hidden]) .device-page")');
  await js('terminalFixture.id=null;terminalFixture.terminal=null');
  await open();
  const again = `AGAIN_${config.marker}`;
  await type(`[Console]::WriteLine('${again.slice(0, 8)}'+'${again.slice(8)}')`);
  await wait(() => buffer(again), 30000);
  await type(`& '${ping}' -t 127.0.0.1`);
  await wait(async () => (await marked()).length > 0);
  report.quitting = true;
  console.log('REPORT ' + JSON.stringify(report));
  stage('app-quit');
  app.quit();
}
async function start() {
  const helper = path.join(__dirname, '..', '..', '..', 'test', 'windows-terminal-profile.cjs');
  const output = await new Promise((resolve, reject) => execFile(process.execPath, [helper, JSON.stringify({ home: config.home, marker: config.marker })],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 30000 },
    (error, stdout) => error ? reject(new Error('profile preflight failed; terminal not started')) : resolve(stdout)));
  const line = output.split(/\r?\n/).find(value => value.startsWith('PROFILE_PREFLIGHT '));
  if (!line) throw new Error('profile preflight did not report; terminal not started');
  report.profilePreflight = JSON.parse(line.slice('PROFILE_PREFLIGHT '.length));
  require(INDEX);
  await run();
}
start().catch(error => {
  report.errors.push(error.message);
  console.log('REPORT ' + JSON.stringify(report));
  stage('app-quit-error');
  app.quit();
});
