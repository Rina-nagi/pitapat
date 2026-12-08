const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { app, BrowserWindow } = require('electron');
const identity = require('../desktop/main/AppIdentity');
const root = process.env.HUB559_LIVE_ROOT;
if (!root || !root.startsWith(process.env.HOME.replace(/\/electronHome$/, ''))) throw new Error('isolated live root is required');
const home = path.join(root, 'electronHome'), appData = path.join(root, 'electronData'), userData = path.join(appData, identity.internalName);
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(path.join(userData, 'session'), { recursive: true });
app.setPath('home', home); app.setPath('appData', appData);
app.setPath('sessionData', path.join(userData, 'session'));
require('../desktop/main/index');
assert.equal(app.getPath('home'), home); assert.equal(app.getPath('appData'), appData); assert.equal(app.getPath('userData'), userData);
console.log('ELECTRON_PATHS', JSON.stringify({ home: app.getPath('home'), appData: app.getPath('appData'), userData: app.getPath('userData') }));
async function wait(predicate, label, milliseconds = 40000) {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {
    try { const value = await predicate(); if (value) return value; } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`timed out: ${label}`);
}
async function windowReady() {
  return wait(async () => {
    const window = BrowserWindow.getAllWindows().find(window => !window.isDestroyed());
    if (!window || window.webContents.isLoadingMainFrame()) return false;
    return await window.webContents.executeJavaScript('Boolean(window.mousecrew?.getHub)') ? window : false;
  }, 'actual main window and contextBridge');
}
async function invoke(expression) { return (await windowReady()).webContents.executeJavaScript(expression); }
async function connected(label) {
  const state = await wait(async () => {
    const result = await invoke('window.mousecrew.getHub()');
    return result.ok && result.value.devices.length && result.value.devices.every(device => ['home', 'connected'].includes(device.state)) ? result.value : false;
  }, label);
  console.log(label, JSON.stringify(state));
}
async function closeAndActivate(label) {
  const window = await windowReady();
  const result = await window.webContents.executeJavaScript('window.mousecrew.connection("local")');
  assert.equal(result.ok, true);
  const baseUrl = result.value.baseUrl;
  window.close();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  assert.equal((await fetch(baseUrl + '/healthz')).status, 200);
  const pids = fs.readFileSync(path.join(root, 'ssh-pids'), 'utf8').trim().split(/\s+/).filter(Boolean);
  const ps = spawnSync('/bin/ps', ['-o', 'pid=,command=', '-p', pids.join(',')], { encoding: 'utf8' });
  assert.match(ps.stdout, /ssh.*-N/);
  console.log(`${label} CLOSED pid=${process.pid} healthz=200 windows=0 ssh_master=present`);
  console.log(ps.stdout.trim());
  app.emit('activate');
  await windowReady();
  console.log(`${label} ACTIVATE windows=${BrowserWindow.getAllWindows().length}`);
}
app.whenReady().then(async () => {
  if (process.env.HUB559_REOPEN === '1') {
    await connected('ELECTRON_REOPENED_RELAY_CONNECTED');
    console.log(`HUB559_ELECTRON_REOPEN_PASS explicit_quit pid=${process.pid}`);
    app.quit(); return;
  }
  const invalid = await invoke('window.mousecrew.setHub("不存在的id")');
  assert.equal(invalid.ok, false); assert.equal(invalid.error.code, 'unknown_device');
  console.log('REAL_CONTEXT_BRIDGE_FAILURE', JSON.stringify(invalid));
  const local = await invoke('window.mousecrew.setHub("local")');
  assert.equal(local.ok, true);
  await connected('ELECTRON_LOCAL_HOME_CONNECTED');
  await closeAndActivate('LOCAL_HOME');
  const relay = await invoke('window.mousecrew.setHub("one")');
  assert.equal(relay.ok, true);
  await connected('ELECTRON_RELAY_CONNECTED');
  await closeAndActivate('SERVER_RELAY');
  console.log(`HUB559_ELECTRON_PASS explicit_quit pid=${process.pid}`);
  app.quit();
}).catch(error => { console.error(error.stack); app.exit(1); });
