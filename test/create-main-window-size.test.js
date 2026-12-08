'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DRIVER = String.raw`
const { app, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const root = __dirname;
app.setPath('home', path.join(root, 'home'));
app.setPath('userData', path.join(root, 'user-data'));
const createMainWindow = require(path.join(ROOT, 'desktop/main/createMainWindow.js'));
let mainWindow;
async function run() {
  await app.whenReady();
  const open = () => createMainWindow({ port: 1, onLoaded() {}, onClosed() {}, beforeReload() {}, isStopping: () => true,
    browserPopout: { openOptions() {}, closeNow() {} }, boundsFile: path.join(app.getPath('userData'), 'main-window-bounds.json') });
  const closed = window => new Promise(resolve => { window.once('closed', resolve); window.close(); });
  const area = screen.getPrimaryDisplay().workArea;
  mainWindow = open();
  const opened = mainWindow.getContentSize(), openedFrame = mainWindow.getBounds();
  mainWindow.setContentSize(400, 500);
  const narrowed = mainWindow.getContentSize();
  const chosen = { x: area.x + 30, y: area.y + 20, width: Math.min(1000, area.width - 60), height: Math.min(650, area.height - 40) };
  mainWindow.setContentSize(chosen.width, chosen.height); mainWindow.setPosition(chosen.x, chosen.y);
  await closed(mainWindow);
  mainWindow = open();
  const reopened = { position: mainWindow.getPosition(), size: mainWindow.getContentSize() };
  await closed(mainWindow);
  fs.writeFileSync(path.join(app.getPath('userData'), 'main-window-bounds.json'), '{broken');
  mainWindow = open();
  const afterBroken = mainWindow.getContentSize();
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ area, opened, openedFrame, narrowed, chosen, reopened, afterBroken }));
}
run().catch(error => { fs.writeFileSync(path.join(root, 'error.txt'), String(error.stack || error)); process.exitCode = 1; })
  .finally(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy(); app.quit(); });
`;

test('the main window opens as large as the screen allows, reopens where it was closed, and cannot be dragged narrower than 960×600', async t => {
  if (process.platform === 'linux') return t.skip('Linux desktop is out of scope: the desktop dependencies carry no Electron binary, so there is no Electron to start');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-window-size-'));
  try {
    fs.mkdirSync(path.join(dir, 'home'));
    fs.mkdirSync(path.join(dir, 'user-data'));
    fs.writeFileSync(path.join(dir, 'driver.cjs'), `const ROOT = ${JSON.stringify(ROOT)};\n${DRIVER}`);
    const { testElectron, testElectronEnv } = await import('../desktop/renderer/test/test-electron.mjs');
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], {
      env: testElectronEnv({ home: path.join(dir, 'home'), tmp: dir }), encoding: 'utf8', timeout: 90_000,
    });
    const errorFile = path.join(dir, 'error.txt');
    const diagnostic = fs.existsSync(errorFile) ? fs.readFileSync(errorFile, 'utf8') : result.stderr;
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, diagnostic);
    const { area, opened, openedFrame, narrowed, chosen, reopened, afterBroken } = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.ok(narrowed[1] < opened[1], `the window did take the smaller size: ${JSON.stringify({ opened, narrowed })}`);
    assert.ok(narrowed[0] >= Math.min(960, area.width), `content width ${narrowed[0]} went under 960`);
    assert.ok(narrowed[1] >= Math.min(600, area.height), `content height ${narrowed[1]} went under 600`);
    assert.ok(openedFrame.x >= area.x && openedFrame.y >= area.y && openedFrame.x + openedFrame.width <= area.x + area.width && openedFrame.y + openedFrame.height <= area.y + area.height, `first launch fits the screen: ${JSON.stringify({ area, openedFrame })}`);
    assert.ok(opened[0] >= Math.min(1440, area.width) - (openedFrame.width - opened[0]) && opened[1] >= Math.min(900, area.height) - (openedFrame.height - opened[1]), `first launch opens as large as the screen allows up to 1440×900: ${JSON.stringify({ area, opened })}`);
    assert.deepEqual(reopened, { position: [chosen.x, chosen.y], size: [chosen.width, chosen.height] }, 'the next launch reopens at the size and place it was closed');
    assert.deepEqual(afterBroken, opened, 'a broken saved file opens like a first launch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
