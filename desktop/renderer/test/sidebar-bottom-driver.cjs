const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, storage, output, width, height, sample, screenshots }) {
  const home = path.join(storage, 'native-home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { width, height, sample, paths, console: [] };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await app.whenReady();
  let win;
  try {
    win = new BrowserWindow({ show: false, width, height, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async selector => {
      for (let i = 0; i < 150; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(20); }
      throw Error('Missing ' + selector + ': ' + await js('document.body.innerText'));
    };
    const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(80); };
    await win.loadFile(path.join(scene, 'desktop/index.html'));
    win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await wait('[data-sidebar-device=local] [data-window=sample] .window-select');
    report.initialStorage = await js('window.sidebarInitialStorage');
    assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    if (sample !== 'dashboard') {
      await click('[data-sidebar-device=local] [data-window=sample] .window-select');
      await wait('.desktop:not([hidden]) .conversation-footer');
    }
    if (sample.startsWith('inspector')) { await click('.desktop:not([hidden]) .inspector-toggle'); await wait('.desktop.inspector-open'); }
    if (sample === 'collapsed') {
      const toggle = await js('document.querySelector(".desktop:not([hidden]) .window-sidebar-toggle").getBoundingClientRect().toJSON()');
      const point = { x: Math.round(toggle.x + toggle.width / 2), y: Math.round(toggle.y + toggle.height / 2) };
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
      await wait('.desktop.sidebar-hidden');
      for (let i = 0; i < 80; i++) {
        for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await delay(15);
        if (await js('document.activeElement.matches(".window-sidebar-toggle")')) break;
      }
      report.keyboardToggle = await js('document.activeElement.matches(".window-sidebar-toggle:focus-visible")');
      assert.equal(report.keyboardToggle, true);
    }
    await js('document.fonts.ready'); await delay(80);
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    Object.assign(report, await js(`(()=>{
      const root=document.querySelector('.desktop:not([hidden])'),rect=n=>n?.getBoundingClientRect().toJSON();
      const textRect=n=>{if(!n)return null;const range=document.createRange();range.selectNodeContents(n);return range.getBoundingClientRect().toJSON()};
      const trigger=root.querySelector('.connection-trigger'),sidebar=root.querySelector('.sidebar');
      const context=[...root.querySelectorAll('.conversation-usage-summary>span')].find(n=>n.textContent.startsWith('Context:'));
      const device=textRect(trigger.querySelector('span')),usage=textRect(context);
      const header=root.querySelector('.conversation-header'),toolbar=root.querySelector('.window-toolbar'),toggle=root.querySelector('.window-sidebar-toggle'),inspector=root.querySelector('.right-inspector');
      const chrome={root:rect(root),toolbar:rect(toolbar),toggle:rect(toggle),title:rect(root.querySelector('.window-title')),header:rect(header),headerVisibility:getComputedStyle(header).visibility,identity:rect(root.querySelector('.identity')),toggleCount:root.querySelectorAll('.window-sidebar-toggle').length,oldWordmark:!!root.querySelector('.app-wordmark'),expanded:toggle.getAttribute('aria-expanded'),sidebarHidden:root.classList.contains('sidebar-hidden')};
      const inspectorLayout=inspector.hidden?null:{box:rect(inspector),heading:rect(inspector.querySelector('.inspector-heading')),search:rect(inspector.querySelector('.board-search')),searchFirst:inspector.querySelector('.board-view').firstElementChild.matches('.board-search'),oldHeading:!!inspector.querySelector('.board-heading')};
      return {chrome,inspectorLayout,composer:rect(root.querySelector('.composer-stack')),viewport:[innerWidth,innerHeight],device,context:usage,delta:usage?(device.top+device.height/2)-(usage.top+usage.height/2):null,trigger:rect(trigger),bottom:rect(root.querySelector('.sidebar-bottom')),sidebar:rect(sidebar),padding:getComputedStyle(sidebar).paddingBottom,footer:rect(root.querySelector('.conversation-footer')),alerts:[...root.querySelectorAll('[role=alert]')].map(n=>n.textContent),overflow:document.documentElement.scrollWidth>innerWidth};
    })()`));
    if (sample !== 'dashboard') assert.ok(report.context && report.context.width > 0, 'Context text is visible');
    if (screenshots) fs.writeFileSync(path.join(output, `${width}x${height}-${sample}.png`), (await win.webContents.capturePage()).toPNG());
    if (sample.startsWith('inspector')) {
      const search = '.desktop:not([hidden]) .board-search input';
      await js(`document.querySelector(${JSON.stringify(search)}).focus()`);
      await win.webContents.insertText('no-match-556'); await delay(80);
      assert.equal(await js('document.querySelectorAll(".desktop:not([hidden]) .order-card-open").length'), 0);
      await js(`document.querySelector(${JSON.stringify(search)}).select()`);
      await win.webContents.insertText('SAMPLE-001'); await wait('.desktop:not([hidden]) .order-card-open');
      const refreshes = await js('window.sidebarRefreshes');
      await click('.desktop:not([hidden]) [aria-label="刷新工单"]');
      assert.equal(await js('window.sidebarRefreshes'), refreshes + 1);
      await click('.desktop:not([hidden]) .order-card-open'); await wait('.desktop:not([hidden]) .order-detail');
      assert.equal(await js('document.querySelector(".desktop:not([hidden]) .order-detail>header h3").textContent'), '这是一条合成工单');
      await click('.desktop:not([hidden]) .order-detail [aria-label="回到工单列表"]'); await wait(search);
      report.orders = { search: true, refresh: true, detailAndBack: true };
    }
    if (sample !== 'collapsed') {
    const point = { x: Math.round(report.trigger.x + report.trigger.width / 2), y: Math.round(report.trigger.y + report.trigger.height / 2) };
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    await wait('.desktop:not([hidden]) .connection-popover');
    report.menu = await js('document.querySelector(".desktop:not([hidden]) .connection-popover").getBoundingClientRect().toJSON()');
    }
    assert.deepEqual(report.alerts, []);
    assert.equal(report.console.some(item => item.level === 'error' || item.level === 3), false, JSON.stringify(report.console));
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(output, `${width}x${height}-${sample}.json`), JSON.stringify(report, null, 2));
    win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
