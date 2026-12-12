const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { openCallScene, until, MAIN_WINDOW } = require('./call-window-scene.cjs');

const { dir, home, userData, output } = JSON.parse(process.argv[2]);
const steps = [];
let report = {};

const step = (name, value = true) => { steps.push({ name, value }); console.log('step ' + name); };

async function run() {
  app.setPath('home', home);
  app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.deepEqual(paths, { home, userData });
  app.on('window-all-closed', () => {});
  await app.whenReady();
  ipcMain.handle('devices:list', () => ({ ok: true, value: [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true, capabilities: [] }] }));

  const scene = await openCallScene({ ipcMain, main: new BrowserWindow({ ...MAIN_WINDOW, show: false }), dir, agentId: 'w1', mainPage: 'main/index.html', picture: null });
  report = Object.assign(scene.report, { paths, steps });
  const { main, callWindow, inMain, inCall, press, cardText, callReady } = scene;
  const pressLatestSettings = () => inCall(`(()=>{const n=[...document.querySelectorAll('button')].filter(n=>n.textContent.trim()==='语音设置').at(-1);if(!n)throw Error('missing 语音设置');n.click();})()`);
  const landsOn = async (kind, before) => {
    await pressLatestSettings();
    await until(() => !callWindow.window.isVisible(), 'call window tucked away for ' + kind);
    const landing = await until(async () => {
      const value = await inMain('window.__voiceLanding()');
      return value && value[kind] !== null && !value.reading && value.scrollTop > 0 && (Math.abs(value[kind]) <= 1 || value.atEnd) && value;
    }, 'main window lands on ' + kind);
    const intents = report.intents.slice(before);
    return {
      landing,
      mainFocused: report.mainFocused,
      callOpen: !!callWindow.window && !callWindow.window.isDestroyed(),
      hangUpIntent: intents.some(intent => intent.type === 'hangup'),
      card: await cardText(),
    };
  };

  await until(() => inMain(`!!document.querySelector('button[aria-label="打电话"]')`), 'call button');
  await press(inMain, '打电话');
  await callReady();
  await inCall(`window.__fakeCall.push({ type: 'connected', at: Date.now() }); window.__fakeCall.push({ type: 'phase', phase: 'listen' })`);
  await until(async () => (await cardText())?.includes('在听'), 'card follows listen');

  await inCall(`window.__fakeCall.push({ type: 'turn', turn: { id: 'q1', side: 'me', text: '', messageId: 'm-q1', error: { kind: 'transcribe', message: 'key 不对。' } } })`);
  await until(() => inCall(`[...document.querySelectorAll('button')].some(n=>n.textContent.trim()==='语音设置')`), 'settings button on the missed turn');
  step('missed words go to speech-to-text', await landsOn('stt', report.intents.length));

  await press(inMain, '回到通话');
  await until(() => callWindow.window.isVisible(), 'back to the call');
  await inCall(`window.__fakeCall.push({ type: 'turn', turn: { id: 'a1', side: 'mouse', text: '这句没念出来', error: { kind: 'speak', message: '额度用完了。' } } })`);
  await until(() => inCall(`[...document.querySelectorAll('button')].filter(n=>n.textContent.trim()==='语音设置').length === 2`), 'settings button on the silent reply');
  step('silent reply goes to text-to-speech', await landsOn('tts', report.intents.length));

  report.errors = report.console.filter(entry => entry.level === 'error' || entry.level === 3);
  await scene.close();
}

run().then(() => { report.passed = true; }, error => { report.error = String(error.stack || error); console.error(error); })
  .finally(() => { fs.writeFileSync(path.join(output, 'call-window-voice-report.json'), JSON.stringify(report, null, 2)); app.exit(report.passed ? 0 : 1); });
