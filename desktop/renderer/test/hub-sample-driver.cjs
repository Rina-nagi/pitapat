const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
function assertIsolatedHome() {
  assert.ok(process.env.HOME, 'HOME 未设置，现场必须使用假家');
  const realHome = fs.realpathSync.native(os.userInfo().homedir), candidate = fs.realpathSync.native(process.env.HOME);
  const relative = path.relative(realHome, candidate), reverse = path.relative(candidate, realHome);
  assert.ok((relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) && (reverse === '..' || reverse.startsWith('..' + path.sep) || path.isAbsolute(reverse)), 'HOME 是真家或在真家之下，现场必须使用假家');
}
module.exports = async function ({ scene, output }) {
  assertIsolatedHome();
  const { app, BrowserWindow, ipcMain } = require('electron');
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-live-'));
  const home = path.join(run, 'home'), userData = path.join(run, 'data'); fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData); app.setPath('sessionData', path.join(run, 'session'));
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), userData);
  const report = { paths: { home: app.getPath('home'), userData: app.getPath('userData') }, boundary: 'real Electron / product App, GlobalSettingsPage, deviceSource / fake hub:* handlers, fixture backend and home snapshots; no SSH or model', screenshots: [], checks: [], console: [], calls: [], preferenceChanges: [] };
  // `defaults` and the plist this reads only exist on macOS; elsewhere the guard has
  // nothing to compare, so the preference comparison stays empty.
  const darwin = process.platform === 'darwin';
  const preferences = file => {
    if (!darwin) return {};
    execFileSync('/usr/bin/defaults', ['export', 'com.github.Electron', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(execFileSync('/usr/bin/python3', ['-c', 'import json,plistlib,sys; print(json.dumps(plistlib.load(open(sys.argv[1], "rb")), default=str))', file], { encoding: 'utf8' }));
  };
  const before = preferences(path.join(output, 'electron-before.plist'));
  const devices = [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true }, { id: 'A', kind: 'ssh', name: '服务器甲', state: 'ready', enabled: true }, { id: 'B', kind: 'ssh', name: '服务器乙', state: 'ready', enabled: true }];
  const row = (deviceId, state, route = 'direct', message = null) => ({ deviceId, role: state === 'home' ? 'home' : 'member', route, state, reason: state === 'failed' ? 'tunnel_failed' : null, message });
  let hub = { homeDeviceId: null, locked: null, busy: false, devices: [] }, releaseRead, releaseSet, releaseRetry;
  ipcMain.handle('devices:list', () => ({ ok: true, value: devices }));
  ipcMain.handle('hub:get', () => { report.calls.push(['getHub']); return new Promise(resolve => { releaseRead = () => resolve({ ok: true, value: hub }); }); });
  ipcMain.handle('hub:set', (_event, id) => { report.calls.push(['setHub', id]); return new Promise(resolve => { releaseSet = () => resolve({ ok: true, value: hub }); }); });
  ipcMain.handle('hub:retry', () => { report.calls.push(['retryHub']); return new Promise(resolve => { releaseRetry = () => resolve({ ok: true, value: hub }); }); });
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1100, height: 900, useContentSize: true, webPreferences: { preload: path.join(scene, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
  const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(20); } throw Error('Missing: ' + condition + '\n' + await js('document.body.innerText')); };
  const active = '.desktop:not([hidden])';
  const click = async selector => { await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(50); };
  const clickText = async label => { await js(`(()=>{const n=[...document.querySelectorAll('${active} button')].find(n=>n.textContent.trim()===${JSON.stringify(label)});if(!n)throw Error('missing button '+${JSON.stringify(label)});n.click()})()`); await delay(50); };
  const choose = async id => { await js(`(()=>{const n=document.querySelector('${active} #settings-hub');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(n,${JSON.stringify(id)});n.dispatchEvent(new Event('change',{bubbles:true}))})()`); await delay(50); };
  const body = () => js(`document.querySelector('${active}').innerText`);
  const save = async name => { await js('document.fonts.ready'); fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); report.screenshots.push({ name, hub: 'fake hub:*' }); };
  const push = async value => { hub = value; win.webContents.send('hub:event', hub); await delay(50); };
  const fieldValue = () => js(`document.querySelector('${active} #settings-hub').value`);
  const groupCount = () => js(`document.querySelector('${active}').querySelectorAll('[data-sidebar-device="local"] .session').length`);
  const kind = async value => { await js(`hubFixture.setKind(${JSON.stringify(value)})`); await delay(80); };
  try {
    await win.loadFile(path.join(scene, 'index.html'));
    assert.deepEqual(await js('hubInitialStorage'), { local: 0, session: 0 });
    await waitFor(`document.querySelectorAll('${active} .workspace').length===9`);
    await click(`${active} [aria-label="全局设置"]`); await waitFor(`document.querySelector('${active} [aria-labelledby=settings-hub-title]').innerText.includes('正在读取中枢信息')`);
    await save('01-loading'); assert.equal(report.calls.length, 1); releaseRead();
    await waitFor(`!!document.querySelector('${active} #settings-hub')`); assert.equal(await fieldValue(), ''); await save('02-no-home');
    await choose('A'); assert.equal(await fieldValue(), ''); assert.equal(report.calls.length, 1);
    assert.match(await body(), /会重启：这台电脑、服务器乙/); await save('03-confirm');
    await clickText('取消'); assert.equal(report.calls.length, 1); assert.equal(await fieldValue(), '');
    await choose('A'); await clickText('确认更换'); assert.deepEqual(report.calls.at(-1), ['setHub', 'A']);
    assert.equal(await js(`document.querySelector('${active} #settings-hub').disabled`), true);
    await push({ homeDeviceId: 'A', locked: null, busy: true, devices: [row('A', 'home', 'self'), row('local', 'joining'), row('B', 'joining', 'relay')] });
    assert.match(await body(), /正在切换….*正在连到主设备…/s); await save('04-switching-joining');
    await push({ ...hub, busy: false, devices: [row('A', 'home', 'self'), row('local', 'connected'), row('B', 'waiting', 'relay', '桥正在重连')] }); releaseSet();
    await waitFor(`!document.querySelector('${active} #settings-hub').disabled`); assert.match(await body(), /已连上主设备.*正在连主设备：桥正在重连/s); await save('05-connected-waiting-relay');
    await push({ ...hub, devices: [row('A', 'home', 'self'), row('local', 'connected'), row('B', 'failed', 'relay', '隧道没接上，请重试')] });
    assert.match(await body(), /没连上：隧道没接上，请重试/); await save('06-failed');
    await clickText('重试'); assert.deepEqual(report.calls.at(-1), ['retryHub']);
    await push({ ...hub, devices: [row('A', 'home', 'self'), row('local', 'connected'), row('B', 'connected', 'relay')] }); releaseRetry(); await delay(60);
    assert.match(await body(), /已连上主设备/); await save('07-retried');
    await push({ ...hub, locked: { reason: 'hand_written_config', message: '这是手动配置的家，请先手动处理配置。' } });
    assert.equal(await js(`document.querySelector('${active} #settings-hub').disabled`), true); assert.equal(await js(`!!document.querySelector('${active} .settings-hub-devices')`), false); await save('08-locked');
    await push({ ...hub, locked: null });
    report.checks.push('real contextBridge get/set/retry/events; confirmation cancel does not call set; switching, joining, waiting, connected, failed/retry, relay and locked');
    await kind('external'); await clickText('group'); await click(`${active} [data-sidebar-device="local"] .session`);
    assert.equal(await groupCount(), 2, 'external keeps both the local and home group rows');
    await waitFor(`document.querySelector('${active} .group-heading h2')?.textContent==='本机工单群'`);
    await save('09-external-two-groups');
    await kind('mousecrew'); await waitFor(`!!document.querySelector('${active} .home-group')`); assert.equal(await groupCount(), 1); await save('10-home-only-auto-switch');
    await kind(undefined); assert.equal(await groupCount(), 2);
    await click(`${active} [aria-label="全局设置"]`); await waitFor(`document.querySelector('${active} [aria-labelledby=settings-hub-title]')`); releaseRead(); await delay(40);
    await kind('mousecrew'); assert.ok(await js(`!!document.querySelector('${active} .global-settings-page')`));
    await clickText('group'); await click(`${active} [data-sidebar-device="local"] .session`); await waitFor(`!!document.querySelector('${active} .home-group')`);
    await click(`${active} [data-sidebar-device="B"] .session`); await waitFor(`document.querySelector('.desktop[data-device=B]').hidden===false`);
    await click(`${active} [aria-label="全局设置"]`); await waitFor(`!!document.querySelector('${active} [aria-labelledby=settings-hub-title]')`); releaseRead(); await waitFor(`!!document.querySelector('${active} #settings-hub')`);
    assert.equal(await fieldValue(), 'A'); assert.equal(await js(`document.querySelector('${active} #settings-hub').disabled`), false);
    await choose('local'); await save('11-remote-confirm'); await clickText('取消');
    report.checks.push('kind external/absent via real homeGroupState/useHomeGroup: two groups; mousecrew: only home, auto-switch only from local group; group tab opens home directly; remote B shares App Hub controls');
    await win.setContentSize(960, 600); await delay(60); await save('12-narrow');
    report.geometry = await js(`(()=>{const page=document.querySelector('${active} .global-settings-page');return {width:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth,pageOverflow:page.scrollWidth>page.clientWidth,devices:[...page.querySelectorAll('.settings-hub-device')].map(n=>({border:getComputedStyle(n).borderWidth,shadow:getComputedStyle(n).boxShadow}))}})()`);
    assert.equal(report.geometry.overflow, false); assert.equal(report.geometry.pageOverflow, false);

    report.checks.push('960 narrowest layout has no horizontal overflow');
    assert.equal(report.console.filter(item => item.level === 'error').length, 0, JSON.stringify(report.console));
    console.log('HUB_SCENE_OK ' + JSON.stringify({ paths: report.paths, screenshots: report.screenshots.length, checks: report.checks, calls: report.calls }));
  } catch (error) { report.error = error.stack; try { await save('error'); } catch {} console.error(error); }
  finally {
    win.destroy(); const after = preferences(path.join(output, 'electron-after.plist'));
    report.preferenceChanges = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    const allowed = ['AppleTextDirection', 'NSForceRightToLeftWritingDirection', 'NSTreatUnknownArgumentsAsOpen', 'SKPurchaseIntentUpdatesLastChecked'];
    if (report.preferenceChanges.some(key => !allowed.includes(key))) report.error = (report.error || '') + '\nUnexpected Electron preference keys: ' + report.preferenceChanges.join(',');
    console.log('ELECTRON_PREFERENCE_CHANGED_KEYS ' + JSON.stringify(report.preferenceChanges));
    report.run = run; fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0);
  }
};
module.exports.assertIsolatedHome = assertIsolatedHome;
