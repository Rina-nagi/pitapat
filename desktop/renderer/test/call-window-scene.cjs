const fs = require('node:fs'), http = require('node:http'), path = require('node:path');

const MAIN = path.join(__dirname, '..', '..', 'main');
const PRELOAD = path.join(__dirname, '..', '..', 'preload');
const CallWindow = require(path.join(MAIN, 'CallWindow.js'));
const DeviceService = require(path.join(MAIN, 'DeviceService.js'));
const registerCallHandlers = require(path.join(MAIN, 'registerCallHandlers.js'));

const MAIN_WINDOW = Object.freeze({ width: 900, height: 640, useContentSize: true, webPreferences: { preload: path.join(PRELOAD, 'index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });

const CALL_TICKET = 'call-window-ticket';
const PNG_HEAD = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, label, tries = 200) {
  for (let i = 0; i < tries; i++) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  throw Error('timed out: ' + label);
}

function backend({ token, agentId, report, avatar }) {
  const state = { png: null, retract: true };
  const agent = encodeURIComponent(agentId);
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url, 'http://127.0.0.1');
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE');
      if (request.method === 'OPTIONS') { response.writeHead(204).end(); return; }
      report.requests.push({ method: request.method, path: url.pathname + url.search, authorized: request.headers.authorization === `Bearer ${token}`, png: body.subarray(0, 8).equals(PNG_HEAD) });
      const json = value => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      const background = `/api/agents/${agent}/call-background`;
      if (url.pathname === background && request.method === 'PUT') { state.png = body; json({ ok: true }); return; }
      if (url.pathname === background && request.method === 'DELETE') { state.png = null; json({ ok: true }); return; }
      if (url.pathname === `/api/agents/${agent}/avatar` && avatar) { response.writeHead(200, { 'Content-Type': 'image/png' }).end(avatar); return; }
      if (url.pathname === background && state.png) { response.writeHead(200, { 'Content-Type': 'image/png' }).end(state.png); return; }
      if (url.pathname === `/api/agents/${agent}/call-ticket` && request.method === 'POST') { json({ ticket: CALL_TICKET, expiresAt: Date.now() + 60000 }); return; }
      if (url.pathname === `/api/agent/${agent}/rounds` && url.searchParams.has('messageId')) { json({ round: { messageId: url.searchParams.get('messageId'), after: 1 } }); return; }
      if (url.pathname === `/api/agent/${agent}/rounds`) { json(state.retract ? { rounds: [] } : { rounds: [], reason: 'unsupported_window' }); return; }
      if (request.method === 'POST' && url.pathname.startsWith(`/api/agent/${agent}/`)) { json({ ok: true }); return; }
      response.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, state, baseUrl: `http://127.0.0.1:${server.address().port}` })));
}

function watchConsole(contents, name, report) {
  contents.on('console-message', (event, level, legacyMessage) => {
    const message = event.message ?? legacyMessage;
    if (message.startsWith('call-intent ')) report.intents.push({ window: name, ...JSON.parse(message.slice('call-intent '.length)) });
    else report.console.push({ window: name, level: event.level ?? level, message });
  });
}

const INERT_MINI = Object.freeze({ onPress() {}, start() {}, update() {}, avatar() {}, stop() {} });

async function openCallScene({ ipcMain, main, dir, agentId, mainPage, picture, avatar = null, mini = INERT_MINI, microphoneAccess }) {
  const report = { requests: [], intents: [], console: [], mainFocused: 0 };
  const token = 'call-window-token';
  const { server, state, baseUrl } = await backend({ token, agentId, report, avatar });
  if (process.platform === 'win32') main.showInactive();
  const status = { state: 'ready' };
  const statusListeners = new Set();
  const callWindow = new CallWindow({ page: 'call/index.html', mini });
  const devices = new DeviceService({
    registry: { list: () => [], localName: () => null },
    server: {
      connection: () => ({ baseUrl, token }), deviceStatus: () => ({ ...status }),
      onStatus: listener => { statusListeners.add(listener); return () => statusListeners.delete(listener); },
    },
    mainWindow: () => main, sendEvent: list => callWindow.devicesChanged(list), restartLocal() {},
    socketRoot: path.join(dir, 'sockets'),
  });
  const setBackend = state => {
    status.state = state;
    for (const listener of statusListeners) listener({ ...status });
  };
  const dialogCalls = [];
  const dialog = { async showOpenDialog(window, options) { dialogCalls.push({ fromCallWindow: window === callWindow.window, options }); return { canceled: false, filePaths: [picture] }; } };
  const focusMainWindow = () => {
    report.mainFocused += 1;
    if (main.isMinimized()) main.restore();
    main.show();
  };
  registerCallHandlers({ ipcMain, devices, callWindow, mainWindow: () => main, focusMainWindow, dialog, fs: require('node:fs/promises'), openMicrophoneSettings: async () => ({ ok: true, value: true }), microphoneAccess });

  main.renderer = Object.freeze({ styleNonce: 'call-window-nonce', contents: new Set([main.webContents.id]), load: (target, page) => target.loadFile(path.join(dir, page)) });
  watchConsole(main.webContents, 'main', report);
  await main.loadFile(path.join(dir, mainPage));

  const inMain = code => main.webContents.executeJavaScript(code, true);
  const inCall = code => callWindow.window.webContents.executeJavaScript(code, true);
  const press = (run, label) => run(`(()=>{const n=[...document.querySelectorAll('button')].find(n=>n.getAttribute('aria-label')===${JSON.stringify(label)}||n.textContent.trim()===${JSON.stringify(label)});if(!n)throw Error('missing '+${JSON.stringify(label)});n.click();})()`);
  const cardText = () => inMain(`document.querySelector('.call-live-card')?.innerText ?? null`);
  let watched = null;
  const callReady = async () => {
    await until(() => callWindow.window, 'call window');
    if (watched !== callWindow.window) { watched = callWindow.window; watchConsole(watched.webContents, 'call', report); }
    await until(() => callWindow.window && !callWindow.window.webContents.isLoading() && inCall('!!window.__fakeCall && window.__fakeCall.listening() > 0 && !!document.querySelector(".call-top")'), 'call page');
  };
  const close = async () => {
    server.close();
    await devices.destroy();
  };
  return { report, server, backend: state, setBackend, main, callWindow, dialogCalls, inMain, inCall, press, cardText, callReady, close, PRELOAD };
}

module.exports = { openCallScene, watchConsole, until, delay, PRELOAD, MAIN_WINDOW, MAIN, CALL_TICKET };
