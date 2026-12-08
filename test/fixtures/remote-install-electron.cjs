const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain } = require('electron');
const DeviceService = require('../../desktop/main/DeviceService');
const registerDeviceHandlers = require('../../desktop/main/registerDeviceHandlers');

const [root, home] = process.argv.slice(-2);
assert.equal(process.env.HOME, home);
app.setPath('home', home);
const appData = path.join(home, 'AppData');
app.setPath('appData', appData);
app.setPath('userData', path.join(appData, 'bridge-fixture'));
const preload = path.resolve(__dirname, '../../desktop/preload/index.js');

async function run() {
  console.log('INSTALL_BRIDGE_PATHS ' + JSON.stringify({ home: app.getPath('home'), userData: app.getPath('userData') }));
  const window = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const backendInstaller = { request() { assert.fail('停用的设备不能发请求'); } };
  const devices = new DeviceService({ registry: { list: () => [{ id: 'disabled', enabled: false }] },
    server: { connection() {} }, mainWindow: () => window, sendEvent() {}, restartLocal() {},
    socketRoot: path.join(root, 'sockets'), Connection: class { constructor() { assert.fail('停用的设备不能开 SSH'); } } });
  registerDeviceHandlers({ ipcMain, deviceHandler: action => action, devices, backendInstaller });
  await window.loadURL('data:text/html,<!doctype html><title>Bridge fixture</title>');
  const result = await window.webContents.executeJavaScript('window.mousecrew.installBackend("disabled")');
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(result));
  await devices.destroy();
  window.destroy();
  app.exit(0);
}

app.whenReady().then(run).catch(error => {
  console.error(error.stack);
  app.exit(1);
});
