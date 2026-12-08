const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

async function buttonStates(win, selector, output, prefix) {
  const js = code => win.webContents.executeJavaScript(code, true), delay = () => new Promise(resolve => setTimeout(resolve, 50));
  const target = `document.querySelector(${JSON.stringify(selector)})`;
  const rect = await js(`(()=>{const r=${target}.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
  const save = async suffix => { await delay(); fs.writeFileSync(path.join(output, prefix + '-' + suffix + '.png'), (await win.webContents.capturePage()).toPNG()); };
  win.webContents.sendInputEvent({ type: 'mouseMove', ...rect }); await delay();
  assert.equal(await js(`${target}.matches(':hover')`), true); await save('hover');
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...rect }); await delay();
  assert.equal(await js(`${target}.matches(':active')`), true); await save('pressed');
  win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 }); win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: 1, y: 1 });
  win.webContents.debugger.attach('1.3');
  try {
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    for (let index = 0; index < 100 && !await js(`document.activeElement===${target} && ${target}.matches(':focus-visible')`); index++) {
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }); await delay();
    }
    assert.equal(await js(`document.activeElement===${target} && ${target}.matches(':focus-visible')`), true); await save('keyboard-focus');
  } finally { win.webContents.debugger.detach(); }
}

module.exports = async function ({ scene, output, selected }) {
  const home = path.join(scene, 'home'), userData = path.join(home, 'user-data'), appData = path.join(home, 'Library', 'Application Support');
  fs.mkdirSync(appData, { recursive: true }); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('appData', appData); app.setPath('userData', userData);
  const report = { paths: { home: app.getPath('home'), appData: app.getPath('appData'), userData: app.getPath('userData') }, samples: [], console: [], behavior: [] };
  assert.equal(report.paths.home, home); assert.equal(report.paths.appData, appData); assert.equal(report.paths.userData, userData);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.on('window-all-closed', () => {}); await app.whenReady(); let win;
  try {
    const scenes = selected.length ? selected : [...Array.from({ length: 32 }, (_, i) => i + 1), 34, 35, 36, 37, 38, 39, 40];
    for (const number of scenes) {
      const width = number === 32 ? 620 : 944, height = 900;
      const storage = path.join(userData, 'Partitions', 'storage-' + number); fs.mkdirSync(storage, { recursive: true });
      assert.equal(fs.readdirSync(storage).length, 0);
      const browserSession = session.fromPartition('persist:storage-' + number);
      assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ number, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let n = 0; n < 160; n++) { if (await js(condition)) return; await delay(30); } throw Error(number + ' not ready: ' + condition + ' ' + await js('document.body.innerText')); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(50); };
      const textClick = async (selector, text) => { await wait(`!![...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)})`); await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)}).click()`); await delay(50); };
      const type = async (label, text) => js(`{const input=document.querySelector('[aria-label="${label}"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event('input',{bubbles:true}));}`);
      const root = '.desktop:not([hidden]) ';
      await win.loadFile(path.join(scene, 'index.html'), { query: { scene: String(number) } });
      await wait('!!window.installFixture && !!document.querySelector(".desktop:not([hidden])")');
      assert.equal(await js('installFixture.initialStorage'), 0);
      if (report.samples.length === 0) {
        await js('console.error("remote-install console-capture-positive-control")'); await delay(30);
        assert.equal(report.console.some(item => item.level === 'error' && item.message === 'remote-install console-capture-positive-control'), true);
        report.consoleProbeSeen = true;
        report.console = report.console.filter(item => item.message !== 'remote-install console-capture-positive-control');
      }
      if ([25, 26, 27, 28, 38].includes(number)) {
        await wait('!!document.querySelector(".onboarding")');
        await textClick('.onboarding button', '另一台设备（服务器等） →');
        if (number !== 25) {
          await textClick('.onboarding button', '输入 SSH 地址');
          await js(`{const input=document.querySelector('#onboarding-ssh');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'server-user@server.example.invalid');input.dispatchEvent(new Event('input',{bubbles:true}));}`);
          await textClick('.onboarding button', '连接'); await wait('!!document.querySelector(".onboarding .remote-install")');
        }
      } else if ([29, 34, 35, 39].includes(number)) {
        await click(root + '[aria-label="连接菜单"]'); await textClick('.connection-popover button', '＋ 添加设备…'); await textClick('.device-add-choice strong', '用 SSH 连一台服务器');
        await type('设备地址', 'server-user@server.example.invalid'); await type('设备名字', '小服务器');
        await textClick('.device-dialog button', '完成'); await wait('!!document.querySelector(".device-dialog .remote-install")');
      } else if (number === 31) {
        await click(root + '[aria-label="连接菜单"]');
        await wait('!!document.querySelector(".connection-popover [data-connection-device=remote] .connection-device-name")');
      } else if (number !== 30) {
        await click(number === 37 ? root + '[aria-label="连接菜单"]' : '[data-sidebar-device=remote] .sidebar-device-name');
        if (number === 37) await click('[data-connection-device=local] .connection-device-name');
        await wait('!!document.querySelector(".desktop:not([hidden]) .device-page")');
      }
      if ([26, 29].includes(number)) assert.equal(await js('!!document.querySelector(".device-connect-progress > .device-connection-status")'), true);
      if ([27, 34].includes(number)) {
        assert.equal(await js('!!document.querySelector(".device-connect-progress > .device-connection-status, .device-connect-progress li[data-state=failed]")'), false);
        report.behavior.push('scene ' + number + ': installation waits for backend, old connection retry is hidden');
      }
      if (number === 40) { await textClick(root + '.remote-install button', '替我装上'); await wait('document.querySelector(".remote-install button")?.disabled'); }
      if ([3, 41, 42, 43].includes(number)) await textClick(root + '.remote-install button', '升级到 0.3.0');
      if (number === 3) await wait('!!document.querySelector(".remote-install-confirm ul")');
      if ([41, 42, 43].includes(number)) {
        if (number === 42) await wait('document.querySelector(".remote-install-confirm")?.innerText.includes("读不到那台")');
        if (number === 43) await wait('document.querySelector(".remote-install-confirm")?.innerText.includes("现在没有正在干活的小机")');
        assert.equal(await js('document.querySelector(".remote-install-confirm [data-variant=primary]").disabled'), number !== 43);
        assert.deepEqual(await js('installFixture.calls.filter(c=>c[0]==="agents-status")'), [['agents-status', 'remote']]);
        if (number !== 43) {
          assert.equal(await js('document.querySelector(".remote-install-confirm").innerText.includes("现在没有正在干活的小机")'), false);
          await click('.remote-install-confirm [data-variant=primary]');
          assert.equal(await js('installFixture.calls.some(c=>c[0]==="upgrade")'), false);
        }
      }
      if (number === 21) { await textClick(root + '.remote-install button', '替我装上'); await wait('document.body.innerText.includes("另一台电脑正在给这台装")'); }
      if ([10, 11, 27, 34].includes(number)) {
        const step = number === 10 ? 'fetch' : 'send';
        await js(`installFixture.bytes({deviceId:'remote',step:${JSON.stringify(step)},bytes:26004685,total:55574528})`);
        await wait('document.body.innerText.includes("24.8 MB")');
        await js(`installFixture.bytes({deviceId:'another-device',step:${JSON.stringify(step)},bytes:52428800,total:55574528})`);
        assert.equal(await js('document.body.innerText.includes("50 MB")'), false);
        report.behavior.push('scene ' + number + ': byte event is scoped to remote');
      }
      if ([24, 36].includes(number)) {
        await textClick(root + (number === 24 ? '.remote-install button' : '.device-backend-actions button'), number === 24 ? '在终端里打好' : '终端');
        await wait('!!document.querySelector(".desktop:not([hidden]) .xterm-screen")');
        await wait('installFixture.calls.some(c=>c[0]==="terminal")'); await delay(200);
        const calls = await js('installFixture.calls');
        assert.equal(calls.find(call => call[0] === 'terminal')[1], 'remote');
        const writes = calls.filter(call => call[0] === 'write');
        if (number === 24) { assert.equal(writes.length, 1); assert.equal(writes[0][2], await js('installFixture.command')); assert.equal(/[\r\n]/.test(writes[0][2]), false); }
        else assert.deepEqual(writes, []);
        report.behavior.push('scene ' + number + ': own-device terminal, ' + (number === 24 ? 'exact command, no Return' : 'no prefill'));
      }
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      if (number === 37) assert.equal(await js('!!document.querySelector(".desktop:not([hidden]) .remote-install")'), false);
      else if (![25, 30, 31, 24, 36].includes(number)) assert.equal(await js('!!document.querySelector(".desktop:not([hidden]) .remote-install")'), true);
      const metrics = await js(`({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,pageOverflow:[...document.querySelectorAll('.desktop:not([hidden]) .device-page:not([hidden])')].some(n=>n.scrollWidth>n.clientWidth),sectionOverflow:[...document.querySelectorAll('.desktop:not([hidden]) .remote-install')].some(n=>n.scrollWidth>n.clientWidth),text:document.querySelector('.desktop:not([hidden])')?.innerText})`);
      report.checking = { number, ...metrics };
      assert.deepEqual([metrics.width, metrics.height], [width, height]); assert.equal(metrics.overflow, false); assert.equal(metrics.pageOverflow, false); assert.equal(metrics.sectionOverflow, false);
      const file = String(number).padStart(2, '0') + '-' + width + '.png';
      fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
      report.samples.push({ number, file, width, height, storageEmptyAtStart: true, ...metrics }); console.log('captured ' + file);
      if ([1, 22].includes(number)) {
        await buttonStates(win, root + '.remote-install' + (number === 22 ? '-linger' : '') + ' button', output, String(number).padStart(2, '0'));
        report.behavior.push('scene ' + number + ': real hover, press and keyboard focus sampled without activating the action');
      }
      if (number === 1) {
        await js(`[...document.querySelectorAll('.desktop:not([hidden]) .remote-install button')].find(n=>n.textContent==='替我装上').click();[...document.querySelectorAll('.desktop:not([hidden]) .remote-install button')].find(n=>n.textContent==='替我装上')?.click()`);
        await wait('document.body.innerText.includes("正在送包")');
        assert.equal(await js('installFixture.calls.filter(c=>c[0]==="install").length'), 1);
        await click(root + '[aria-label="返回"]'); await click('[data-sidebar-device=remote] .sidebar-device-name');
        await wait('document.body.innerText.includes("正在送包")');
        await js(`installFixture.finish({ok:false,step:'send',text:'送包没有完成：连接已中断，请重试。'})`); await delay(50);
        assert.equal(await js(`document.querySelector('.desktop:not([hidden]) .remote-install').innerText.split('送包没有完成：连接已中断，请重试。').length-1`), 1);
        assert.equal(await js('!!document.querySelector(".desktop:not([hidden]) .remote-install")'), true);
        await js('installFixture.clear()'); await delay(50);
        assert.equal(await js('!!document.querySelector(".desktop:not([hidden]) .remote-install")'), false);
        report.behavior.push('install: synchronous repeat locked; route return keeps snapshot progress; failed result shown once; disabled device removes installation');
      }
      if (number === 31) {
        await click('[data-connection-device=remote] .connection-device-name');
        await wait('!!document.querySelector(".desktop:not([hidden]) .device-page") && document.querySelector(".desktop:not([hidden]) .dashboard-caption")?.textContent==="小服务器"');
        report.behavior.push('connection list: remote name opens that device page');
      }
      if (number === 28) {
        await textClick(root + '.remote-install button', '在终端里打好'); await wait('installFixture.calls.some(c=>c[0]==="write")');
        const writes = await js('installFixture.calls.filter(c=>c[0]==="write")');
        assert.equal(writes.length, 1); assert.equal(await js('installFixture.calls.find(c=>c[0]==="terminal")[1]'), 'remote'); assert.equal(writes[0][2], await js('installFixture.command')); assert.equal(/[\r\n]/.test(writes[0][2]), false);
        report.behavior.push('onboarding result: generic device-terminal route prefills the target command once without Return');
      }
      if (number === 3) {
        assert.equal(await js('document.querySelector(".remote-install-confirm ul").innerText.includes("小助手") && document.querySelector(".remote-install-confirm ul").innerText.includes("资料整理")'), true);
        await textClick('.remote-install-confirm button', '取消'); assert.equal(await js('installFixture.calls.some(c=>c[0]==="install"||c[0]==="upgrade")'), false);
        report.behavior.push('upgrade: busy and starting listed; cancel sends no request');
      }
      if (number === 41) {
        await js('installFixture.finishRoster()');
        await wait('!!document.querySelector(".remote-install-confirm ul")');
        assert.deepEqual(await js('[...document.querySelectorAll(".remote-install-confirm li")].map(n=>n.textContent)'), ['小助手', '资料整理']);
        assert.equal(await js('document.querySelector(".remote-install-confirm [data-variant=primary]").disabled'), false);
        fs.writeFileSync(path.join(output, '41-roster-read.png'), (await win.webContents.capturePage()).toPNG());
      }
      if ([41, 43].includes(number)) {
        await click('.remote-install-confirm [data-variant=primary]');
        await wait('installFixture.calls.some(c=>c[0]==="upgrade")');
        assert.equal(await js('installFixture.calls.filter(c=>c[0]==="upgrade").length'), 1);
      }
      if ([41, 42, 43].includes(number)) report.behavior.push('scene ' + number + ': real device-page confirmation, ' + ({ 41: 'unread blocked then target busy/starting listed and confirmed', 42: 'read failure blocked, never shown as empty', 43: 'authoritatively empty roster enabled and confirmed' }[number]));
      if ([5, 38, 39].includes(number)) { await textClick(root + '.remote-install button', '先更新 App'); await wait('document.querySelector(".desktop:not([hidden]) .dashboard-caption")?.textContent==="全局设置"'); assert.equal(await js('!!document.querySelector(".device-dialog")'), false); report.behavior.push('scene ' + number + ' update_app: opens global settings, add dialog closed'); }
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
  } catch (error) { report.error = error.stack; console.error(error); if (win && !win.isDestroyed()) fs.writeFileSync(path.join(output, 'failed.png'), (await win.webContents.capturePage()).toPNG()); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
