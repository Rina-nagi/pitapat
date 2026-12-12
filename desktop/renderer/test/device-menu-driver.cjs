const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  try {
    for (const width of [1100, 1440]) for (const kind of ['menu-connected', 'menu-disabled', 'sidebar', 'remote-logs', 'local-logs']) {
      const height = 900, context = `${width}-${kind}`, storage = path.join(partitions, 'storage-' + context);
      fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0); report.storage.push({ context, path: storage });
      const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const root = '.desktop:not([hidden]) ';
      const key = async keyCode => { win.webContents.sendInputEvent({ type: 'keyDown', keyCode }); if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode }); await delay(60); };
      const click = async selector => {
        await wait(`!!document.querySelector(${JSON.stringify(selector)})`);
        const point = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),r=n.getBoundingClientRect(),x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);if(!n.contains(document.elementFromPoint(x,y)))throw Error('occluded '+${JSON.stringify(selector)});return{x,y}})()`);
        win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 }); await delay(20);
        win.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 }); await delay(80);
      };
      const menu = async () => { await click(root + '.connection-trigger'); await wait('!!document.querySelector(".connection-popover")'); };
      const select = async id => { await menu(); await click(`[data-connection-device=${id}] .connection-device-name`); await wait(`!!document.querySelector('.desktop:not([hidden])[data-device=${id}] .device-page')`); await wait(`!!document.querySelector('.desktop:not([hidden])[data-device=${id}] .device-tabs')`); await delay(100); };
      const logs = async id => { await click(`.desktop:not([hidden])[data-device=${id}] [id$="-device-tab-logs"]`); await wait(`!!document.querySelector('.desktop:not([hidden])[data-device=${id}] .device-log-rows')`); await delay(100); };
      await win.loadFile(path.join(scene, 'desktop/index.html'), { query: { case: kind } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await wait('document.querySelectorAll("[data-sidebar-device]").length===2');
      assert.deepEqual(await js('deviceMenuFixture.initialStorage'), { local: 0, session: 0 });
      await click('[data-sidebar-device=local] [data-window=primary] .window-select');
      const transitions = []; let terminal;
      if (kind.endsWith('logs')) {
        await select('remote');
        const focus = await js(`(a=>a===document.body?'body':a.closest('[data-device]')?.dataset.device+' '+(a.getAttribute('aria-label')||a.tagName))(document.activeElement)`);
        await logs('remote');
        transitions.push(await js(`({focus:${JSON.stringify(focus)},selected:document.querySelector('.desktop:not([hidden])').dataset.device,localPage:!!document.querySelector('[data-device=local] .device-page'),remoteLog:document.querySelector('[data-device=remote] .device-log-rows').innerText})`));
        if (kind === 'local-logs') {
          await select('local');
          if (label === 'after') {
            const openTerminal = async () => { await js('document.querySelector(".desktop:not([hidden]) .device-page").scrollTop=0'); await click(root + '.device-backend-actions button:last-child'); await wait('!!document.querySelector(".desktop:not([hidden]) .terminal-workspace:not([hidden])")'); };
            await openTerminal(); await wait('deviceMenuFixture.terminals.opened.length===1');
            await wait('deviceMenuFixture.terminal?.buffer.active.getLine(0)?.translateToString().includes("C001 session kept")');
            await js('deviceMenuFixture.firstTerminal=deviceMenuFixture.terminal;true');
            const panel = await js('document.querySelector(".desktop:not([hidden]) .terminal-panel").id');
            await select('local');
            assert.equal(await js('document.querySelector(".desktop:not([hidden]) .terminal-workspace").hidden'), true);
            await openTerminal();
            terminal = await js('({panel:document.querySelector(".desktop:not([hidden]) .terminal-panel").id,text:deviceMenuFixture.terminal.buffer.active.getLine(0).translateToString(),same:deviceMenuFixture.firstTerminal===deviceMenuFixture.terminal,...deviceMenuFixture.terminals})');
            assert.equal(terminal.panel, panel); assert.equal(terminal.same, true); assert.match(terminal.text, /C001 session kept/); assert.equal(terminal.opened.length, 1); assert.deepEqual(terminal.closed, []);
            await select('local');
          }
          await logs('local');
        }
      } else if (kind.startsWith('menu')) await menu();
      if (kind === 'menu-connected') {
        await key('Escape'); assert.equal(await js(`document.activeElement===document.querySelector(${JSON.stringify(root + '.connection-trigger')})`), true);
        await key('Enter'); await wait('!!document.querySelector(".connection-popover")');
        assert.equal(await js(`document.querySelector(${JSON.stringify(root + '.connection-trigger')}).getAttribute('aria-expanded')`), 'true');
      }
      if (kind === 'sidebar') { await click('[data-sidebar-device=remote] .sidebar-device-toggle'); assert.equal(await js('document.querySelector("[data-sidebar-device=local] .sidebar-device-content").hidden'), false); }
      await js('document.fonts.ready'); await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const item = await js(`(()=>{const root=document.querySelector('.desktop:not([hidden])'),popover=root.querySelector('.connection-popover'),trigger=root.querySelector('.connection-trigger'),page=root.querySelector('.device-page'),heading=page?.querySelector('.device-log-section h2'),rect=n=>{const r=n.getBoundingClientRect();return{top:r.top,bottom:r.bottom,left:r.left,right:r.right}};return{viewport:{width:innerWidth,height:innerHeight},selected:root.dataset.device,summary:trigger.innerText,tone:trigger.querySelector('.connection-dot').dataset.tone,health:trigger.querySelector('.connection-dot').getAttribute('aria-label'),triangle:trigger.innerText.includes('▴'),background:popover&&getComputedStyle(popover).backgroundColor,localHeader:!!document.querySelector('[data-sidebar-device=local] .sidebar-device-heading'),localToggle:!!document.querySelector('[data-sidebar-device=local] .sidebar-device-toggle'),localHidden:document.querySelector('[data-sidebar-device=local] .sidebar-device-content').hidden,sidebarOrder:[...document.querySelectorAll('[data-sidebar-device]')].map(n=>n.dataset.sidebarDevice),remoteHeader:document.querySelector('[data-sidebar-device=remote] .sidebar-device-name').textContent,logHeading:heading&&rect(heading),page:page&&rect(page),scrollTop:page?.scrollTop,logText:page?.querySelector('.device-log-rows')?.innerText,menuLabels:[...root.querySelectorAll('.connection-device-name')].map(n=>n.getAttribute('aria-label')),reads:deviceMenuFixture.reads};})()`);
      item.context = context; item.transitions = transitions; item.terminal = terminal; item.file = `${label}-${context}.png`;
      assert.deepEqual(item.viewport, { width, height });
      if (label === 'after') {
        assert.equal(item.localHeader, false); assert.equal(item.localToggle, false); assert.equal(item.localHidden, false); assert.deepEqual(item.sidebarOrder, ['local', 'remote']); assert.equal(item.remoteHeader, '样张远端'); assert.equal(item.triangle, false);
        assert.equal(item.summary, '2 台设备'); assert.deepEqual([item.tone, item.health], kind === 'menu-disabled' ? ['partial', '1 台已断开'] : ['ready', '已连接']);
        if (kind.startsWith('menu')) assert.deepEqual(item.menuLabels, ['打开这台电脑的设备页', '打开样张远端的设备页']);
        if (kind.endsWith('logs')) {
          const id = kind === 'remote-logs' ? 'remote' : 'local'; assert.equal(item.selected, id); assert.match(item.logText, new RegExp(id + ' 的日志'));
          assert.ok(item.logHeading.top >= item.page.top && item.logHeading.bottom <= item.page.bottom, 'log heading is visible without manual scrolling');
          assert.equal(transitions[0].localPage, false, 'opening remote logs must not open local DevicePage');
          assert.equal(transitions[0].selected, 'remote'); assert.match(transitions[0].remoteLog, /remote 的日志/);
        }
      }
      if (screenshots) fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG());
      report.samples.push(item); console.log(context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(item => item.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
