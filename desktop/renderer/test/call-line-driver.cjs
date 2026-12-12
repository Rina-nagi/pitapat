const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs'), path = require('node:path');
const { openCallScene, watchConsole, until, delay, MAIN_WINDOW, MAIN, CALL_TICKET } = require('./call-window-scene.cjs');
const microphoneAccess = require(path.join(MAIN, 'microphoneAccess.js'));
const { WebSocketServer } = require(require.resolve('ws', { paths: [path.join(__dirname, '..', '..', '..')] }));

const { dir, home, userData, output, standInMicrophone } = JSON.parse(process.argv[2]);
const steps = [];
let report = {}, line = null;

const step = (name, value = true) => { steps.push({ name, value }); console.log('step ' + name); };

app.commandLine.appendSwitch('use-fake-device-for-media-stream');

function callLine(server) {
  const line = { sockets: [], frames: [], texts: [], urls: [] };
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    line.urls.push(request.url);
    wss.handleUpgrade(request, socket, head, ws => {
      const own = { ws, closed: false };
      line.sockets.push(own);
      ws.on('message', (data, binary) => {
        if (binary) { line.frames.push({ socket: line.sockets.indexOf(own), at: line.texts.length, bytes: Buffer.from(data) }); return; }
        const intent = JSON.parse(data.toString());
        line.texts.push({ ...intent, socket: line.sockets.indexOf(own) });
        if (intent.type === 'mute') ws.send(JSON.stringify({ type: 'muted', muted: intent.muted }));
      });
      ws.on('close', () => { own.closed = true; });
    });
  });
  line.latest = () => line.sockets.at(-1);
  line.push = event => line.latest().ws.send(typeof event === 'string' ? event : JSON.stringify(event));
  line.close = () => { for (const { ws } of line.sockets) ws.terminate(); wss.close(); };
  return line;
}

const nonSilent = frame => { for (let i = 0; i < frame.length; i += 2) if (frame.readInt16LE(i) !== 0) return true; return false; };

async function run() {
  app.setPath('home', home);
  app.setPath('userData', userData);
  app.on('window-all-closed', () => {});
  await app.whenReady();

  const system = { status: 'denied', asked: 0 };
  const systemPreferences = { getMediaAccessStatus: () => system.status, askForMediaAccess: async () => { system.asked += 1; return true; } };
  let allowMicrophone = false;
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission !== 'media' || allowMicrophone));

  const scene = await openCallScene({ ipcMain, main: new BrowserWindow({ ...MAIN_WINDOW, show: false }), dir, agentId: 'w1', mainPage: 'main/index.html', picture: null,
    microphoneAccess: () => microphoneAccess({ platform: process.platform, systemPreferences }) });
  report = Object.assign(scene.report, { steps });
  const { inMain, inCall, press, cardText, callWindow } = scene;
  line = callLine(scene.server);
  const tickets = () => scene.report.requests.filter(request => request.method === 'POST' && request.path === '/api/agents/w1/call-ticket');
  const hangups = socket => line.texts.filter(text => text.socket === socket && text.type === 'hangup').length;
  const callText = () => inCall(`document.querySelector('main.call')?.innerText ?? ''`);
  const callReady = async () => {
    await until(() => callWindow.window, 'call window');
    watchConsole(callWindow.window.webContents, 'call', scene.report);
    await until(() => !callWindow.window.webContents.isLoading() && inCall(`!!document.querySelector('.call-top')`), 'call page');
  };

  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'call button');
  await press(inMain, '打电话');
  await callReady();
  const systemRefused = await until(async () => { const text = await callText(); return text.includes('没有麦克风权限') && text; }, 'system refusal shown');
  step('the system refuses the microphone', { text: systemRefused, tickets: tickets().length, sockets: line.sockets.length });

  system.status = 'granted';
  if (!standInMicrophone) {
    await press(inCall, '重新拨打');
    await until(() => line.sockets.length === 1 && line.sockets[0].closed, 'line opened then dropped after the page refusal');
    const pageRefused = await until(async () => { const text = await callText(); return text.includes('没有麦克风权限') && text; }, 'page refusal shown');
    step('the page refuses the microphone', { text: pageRefused, frames: line.frames.length, hangup: hangups(0) });
  }

  allowMicrophone = true;
  await press(inCall, '重新拨打');
  const liveSocket = line.sockets.length;
  await until(() => line.sockets.length === liveSocket + 1 && line.frames.filter(frame => frame.socket === liveSocket).length >= 60, 'microphone frames go up', 400);
  const live = line.frames.filter(frame => frame.socket === liveSocket);
  step('the line opens with a ticket', { tickets: tickets().length, authorized: tickets().every(request => request.authorized), ticketInUrl: line.urls.every(url => url === '/ws/call/w1?ticket=' + CALL_TICKET) && line.urls.length });
  step('microphone frames go up', { frames: live.length, sizes: [...new Set(live.map(frame => frame.bytes.length))], sound: live.some(frame => nonSilent(frame.bytes)) });

  line.push({ type: 'connected', at: Date.now() });
  line.push({ type: 'phase', phase: 'listen' });
  line.push({ type: 'turn', turn: { id: 'm1', side: 'mouse', text: '电话那头的回话', spokenTo: 0 } });
  const tone = Buffer.alloc(4800);
  for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), i * 2);
  line.push(tone);
  line.push(tone.subarray(0, 4799));
  line.push({ type: 'audio:clear' });
  const card = await until(async () => { const text = await cardText(); return text?.includes('在听') && text; }, 'card follows listen');
  const reply = await until(async () => { const text = await callText(); return text.includes('电话那头的回话') && text; }, 'reply shown');
  step('downstream events and audio arrive', { card, reply: reply.includes('电话那头的回话') });

  await press(inCall, '静音');
  await until(() => line.texts.some(text => text.type === 'mute' && text.muted === true), 'mute sent');
  const muteAt = line.texts.findIndex(text => text.type === 'mute' && text.muted === true);
  await delay(600);
  const afterMute = line.frames.filter(frame => frame.socket === liveSocket && frame.at > muteAt).length;
  await press(inCall, '静音');
  await until(() => line.texts.some(text => text.type === 'mute' && text.muted === false), 'unmute sent');
  const unmuteAt = line.texts.findIndex(text => text.type === 'mute' && text.muted === false);
  await until(() => line.frames.some(frame => frame.socket === liveSocket && frame.at > unmuteAt), 'frames resume after unmute');
  step('mute stops the microphone frames', { afterMute, pressed: await inCall(`document.querySelector('button[aria-label="静音"]').getAttribute('aria-pressed')`) });

  const ending = callWindow.window;
  await press(inCall, '挂断');
  await until(() => ending.isDestroyed() && line.latest().closed, 'hung up');
  step('hang up closes the line', { hangup: hangups(liveSocket), asked: system.asked });

  report.errors = report.console.filter(entry => entry.level === 'error' || entry.level === 3);
  line.close();
  await scene.close();
}

const lineState = () => line && { urls: line.urls, closed: line.sockets.map(own => own.closed), frames: line.frames.length, texts: line.texts };

run().then(() => { report.passed = true; }, error => { report.error = String(error.stack || error) + '\nline: ' + JSON.stringify(lineState()); console.error(report.error); })
  .finally(() => { fs.writeFileSync(path.join(output, 'call-line-report.json'), JSON.stringify(report, null, 2)); app.exit(report.passed ? 0 : 1); });
